//! The device's database: one SQLite file, encrypted page by page with SQLCipher (AES-256), under
//! a 256-bit key the OS keychain holds (krnl-keys). Without the key the file is noise: no table
//! names, no text. The write-ahead log is encrypted the same way.
//!
//! Reads run in a snapshot on one of a few reader connections, so a long read never blocks a write
//! and always sees one consistent moment. Writes run one at a time on the single writer, which makes
//! every write transaction serializable without retries.
//!
//! Every read notes what it read and every write what it wrote (`track`), by the same rules as
//! today's backend, so the API can tell each open window exactly which of its queries to run again.
//! Every write is also kept as field-level changes in the change log (`ops`), which is what sync
//! sends between devices.
//!
//! Listings walk rows with equal fields in creation order (`Read::scan`), or along a Convex index in
//! its own order (`Read::walk`, `index`), or a search index's matches best first (`Read::search`,
//! `search`).

mod changed_pages;
mod db_identity;
mod deletions;
mod docs;
mod index;
mod numbers;
mod ops;
mod pages;
mod places;
mod readers;
mod schema;
mod search;
pub mod sign_in;
pub mod sync_authority_store;
pub mod sync_rebuild;
pub mod sync_seed;
mod threads;
mod today;
pub mod track;

pub use changed_pages::{Mark as PageMark, PagesUnknown};

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use anyhow::{bail, ensure, Context, Result};
use krnl_core::sync_types::{ApplyReceipt, BatchProvenance, Change, Operation, RowMutation, TransactionId, TypedRowId};
use krnl_core::{Clock, Hlc, Table};
use rusqlite::config::DbConfig;
use rusqlite::{ffi, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};

pub use db_identity::{require_single_database_link, DatabaseFileId};
pub use docs::{refuse_nul, strip_nul, CapturedV2Mutation, Doc, Order, Page, Tracked};
pub use index::{held_run, Cursor, Index, IndexRange};
pub use numbers::{
    ASSIGNMENT as ISSUE_NUMBER_ASSIGNMENT, ISSUED as ISSUE_NUMBER_ISSUED, REDIRECT as ISSUE_NUMBER_REDIRECT,
};
use ops::V2Record;
pub use ops::{AcceptedV2Operation, Op, PrunedOpsBatch, V2Apply, TOMBSTONE};
pub use pages::{line_length, PageAt, PageWords};
pub use places::DELETED_BODY;
pub use rusqlite;
pub use schema::{kept_field, KEPT_FIELDS};
pub use search::words::SearchMove;
pub use search::{SearchIndex, SearchQuery, SEARCH_LIMIT};
pub use threads::answered_at;
pub use track::Scopes;

/// A read-only snapshot of the database.
pub struct Read<'c> {
    conn: &'c Connection,
    record_legacy_ops: bool,
    reads: RefCell<Scopes>,
    /// The first error a walk met (a row it could not load), which ended that walk. The read or
    /// write then fails with it, so nothing acts on a walk that stopped short (`Tracked`).
    broken: RefCell<Option<anyhow::Error>>,
    /// What each search of this read ranked (`Read::hits`).
    ranked: RefCell<std::collections::HashMap<String, Vec<search::Hit>>>,
    /// The rows being deleted for good, once asked (`Read::being_deleted`). None in a write, which can start one.
    under_way: Option<std::cell::OnceCell<HashSet<String>>>,
}

impl<'c> Read<'c> {
    fn new(conn: &'c Connection, record_legacy_ops: bool) -> Read<'c> {
        Read {
            conn,
            record_legacy_ops,
            reads: RefCell::default(),
            broken: RefCell::default(),
            ranked: RefCell::default(),
            under_way: Some(Default::default()),
        }
    }

    pub fn conn(&self) -> &Connection {
        self.conn
    }

    /// Keeps the first error a walk met; later ones are what followed from it.
    pub(crate) fn walk_failed(&self, e: anyhow::Error) {
        let mut broken = self.broken.borrow_mut();
        if broken.is_none() {
            *broken = Some(e);
        }
    }

    /// Whether every row asked for so far could be loaded. When one could not, this read fails, and nothing it found may
    /// be kept.
    pub fn is_whole(&self) -> bool {
        self.broken.borrow().is_none()
    }

    /// What this snapshot has read so far, by scope and table.
    pub fn reads(&self) -> Scopes {
        self.reads.borrow().clone()
    }

    pub fn apply_receipt_v2(&self, hash: &[u8; 32]) -> Result<Option<ApplyReceipt>> {
        self.require_complete_journal()?;
        if !self.has_v2_migration(&SYNC_CAPTURE_MIGRATION)? {
            return Ok(None);
        }
        let receipt: Option<String> = self
            .conn()
            .prepare_cached("select receipt from sync_receipts_v2 where batch_hash = ?1")?
            .query_row([hash], |r| r.get(0))
            .optional()?;
        Ok(receipt.as_deref().map(serde_json::from_str).transpose()?)
    }

    pub fn pending_sync_dirty_v2(&self, limit: u32) -> Result<Vec<(i64, TypedRowId)>> {
        self.require_complete_journal()?;
        if !self.has_v2_migration(&SYNC_CAPTURE_MIGRATION)? {
            return Ok(Vec::new());
        }
        let mut stmt =
            self.conn().prepare_cached("select generation, tbl, id from sync_dirty_v2 order by generation limit ?1")?;
        let mut rows = stmt.query([limit])?;
        let mut pending = Vec::new();
        while let Some(row) = rows.next()? {
            pending.push((row.get(0)?, sync_row_from_sql(row.get(1)?, row.get(2)?)?));
        }
        Ok(pending)
    }

    /// Contributions that survive the current cut, including local authoring and installed baselines.
    pub fn eligible_operations_v2(&self, row: &TypedRowId) -> Result<Vec<AcceptedV2Operation>> {
        if !self.has_v2_migration(&SYNC_CAPTURE_MIGRATION)? {
            return Ok(Vec::new());
        }
        let eligible: HashSet<Vec<u8>> = self
            .conn()
            .prepare_cached(
                "select j.op_id from sync_journal_v2 j where j.tbl = ?1 and j.id = ?2
               and (exists (select 1 from sync_retained_ops_v2 r where r.op_id = j.op_id)
                 or exists (select 1 from sync_batch_ops_v2 b where b.op_id = j.op_id
                    and not exists (select 1 from sync_excluded_batches_v2 x where x.batch_hash = b.batch_hash)))",
            )?
            .query_map((row.table().number(), row.id()), |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut history = self.accepted_operations_v2(row)?;
        history.retain(|entry| eligible.contains(&entry.identity));
        Ok(history)
    }

    fn sync_has_origin_v2(&self, row: &TypedRowId) -> Result<bool> {
        Ok(self
            .conn()
            .prepare_cached("select exists(select 1 from sync_origins_v2 where tbl = ?1 and id = ?2)")?
            .query_row((row.table().number(), row.id()), |r| r.get(0))?)
    }

    fn sync_linked_rows_v2(&self, row: &TypedRowId) -> Result<BTreeSet<TypedRowId>> {
        let mut stmt = self.conn().prepare_cached(
            "select parent_tbl, parent_id from sync_parent_links_v2 where child_tbl = ?1 and child_id = ?2
             union select child_tbl, child_id from sync_parent_links_v2 where parent_tbl = ?1 and parent_id = ?2",
        )?;
        let mut rows = stmt.query((row.table().number(), row.id()))?;
        let mut linked = BTreeSet::new();
        while let Some(found) = rows.next()? {
            linked.insert(sync_row_from_sql(found.get(0)?, found.get(1)?)?);
        }
        Ok(linked)
    }

    fn has_v2_migration(&self, migration: &schema::Migration) -> Result<bool> {
        Ok(self
            .conn()
            .prepare_cached("select exists(select 1 from migrations where name = ?1)")?
            .query_row([migration.name], |r| r.get(0))?)
    }
}

fn sync_row_from_sql(table: u32, id: String) -> Result<TypedRowId> {
    TypedRowId::new(Table::from_number(table).context("unknown sync table")?, id)
}

/// The AI connection a change is made through. The write carries it, so whatever it writes or starts on
/// the way can name it and keep to what its owner allows, however deep the call goes.
#[derive(Debug, Default)]
pub struct Acting {
    /// The app and the person it acts for ("Claude", "Rohan"), when it acts as them. An agent is a
    /// member of its own, so it needs no other name.
    pub operator: Option<(String, String)>,
    /// Whether the call may start an agent. If not, a run it would start is refused and noted here.
    pub may_start: bool,
    pub tried_to_start: std::cell::Cell<bool>,
    /// Try the call and keep nothing: its person is asked first. `undone` notes that there was something.
    pub trial: bool,
    pub undone: std::cell::Cell<bool>,
}

/// A write transaction. Reads inside it see its own writes.
pub struct Write<'c> {
    read: Read<'c>,
    store: &'c Store,
    writes: RefCell<Scopes>,
    deletions: RefCell<deletions::Touched>,
    /// What to put back outside the database if the transaction does not commit (`on_rollback`).
    undo: RefCell<Vec<Box<dyn FnOnce()>>>,
    after_commit: RefCell<Vec<Box<dyn FnOnce()>>>,
    committed: std::cell::Cell<bool>,
    sync_transaction: std::cell::OnceCell<TransactionId>,
    local_projection: std::cell::Cell<bool>,
    last_hlc: std::cell::Cell<Option<Hlc>>,
    /// Rows changed by `note_seen` alone.
    seen: std::cell::Cell<u64>,
    acting: std::cell::OnceCell<std::rc::Rc<Acting>>,
}

impl Drop for Write<'_> {
    /// A transaction that did not commit (its function failed or panicked, or the commit failed)
    /// takes back what it changed outside the database.
    fn drop(&mut self) {
        if !self.committed.get() {
            for undo in self.undo.take().into_iter().rev() {
                // One that panics neither stops the rest nor, while a failed write unwinds, aborts.
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(undo)).ok();
            }
        }
    }
}

impl<'c> std::ops::Deref for Write<'c> {
    type Target = Read<'c>;
    fn deref(&self) -> &Read<'c> {
        &self.read
    }
}

impl<'c> Write<'c> {
    /// Say which AI connection makes this change, before it makes any. Once for a transaction.
    pub fn act_as(&self, acting: std::rc::Rc<Acting>) {
        self.acting.set(acting).ok();
    }

    pub fn acting(&self) -> Option<&Acting> {
        self.acting.get().map(|a| &**a)
    }

    /// Note when someone was last heard from: set these fields of a row to that moment, and nothing else. A
    /// transaction that did only this is no reason for another whole backup (`Store::only_seen_since`), so never use
    /// it for a moment that a person or an AI would miss after a restore.
    pub fn note_seen(&self, table: Table, id: &str, fields: &[&str], at: &serde_json::Value) -> Result<()> {
        ensure!(at.is_number(), "a moment is a number");
        let before = self.conn().total_changes();
        self.patch(table, id, fields.iter().map(|field| ((*field).to_owned(), at.clone())).collect())?;
        // More than the one row means that something else goes with it, such as a log. Then it counts as any write.
        if self.conn().total_changes() - before == 1 {
            self.seen.set(self.seen.get() + 1);
        }
        Ok(())
    }

    /// Apply a local projection with normal row/index tracking and without writing either log.
    /// The caller owns projection fields and must use ordinary writes for shared facts.
    pub fn project_locally<T>(&self, f: impl FnOnce(&Write) -> Result<T>) -> Result<T> {
        struct Restore<'a>(&'a std::cell::Cell<bool>, bool);
        impl Drop for Restore<'_> {
            fn drop(&mut self) {
                self.0.set(self.1);
            }
        }
        let _restore = Restore(&self.local_projection, self.local_projection.replace(true));
        self.sync_atomic(|| f(self))
    }

    /// Let a helper fail inside a larger writer without leaving app rows, logs or invalidations.
    pub fn sync_atomic<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
        self.conn().execute_batch("savepoint sync_atomic")?;
        let writes = self.writes();
        let undo_count = self.undo.borrow().len();
        let commit_count = self.after_commit.borrow().len();
        let result = f();
        if result.is_err() {
            self.conn().execute_batch("rollback to sync_atomic; release sync_atomic")?;
            self.writes.replace(writes);
            self.after_commit.borrow_mut().truncate(commit_count);
            let undo = self.undo.borrow_mut().split_off(undo_count);
            for undo in undo.into_iter().rev() {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(undo)).ok();
            }
        } else {
            self.conn().execute_batch("release sync_atomic")?;
        }
        result
    }

    fn install_v2_migration(&self, migration: &schema::Migration) -> Result<()> {
        self.require_sync_writer()?;
        if !self.has_v2_migration(migration)? {
            self.conn().execute_batch(migration.sql)?;
            self.conn().execute("insert into migrations (name, at) values (?1, ?2)", (migration.name, now_ms()))?;
        }
        Ok(())
    }

    /// Commit verified mutations, their signed batch provenance and dirty keys together.
    /// Operations waiting for a creation remain in the journal and have no app-row effect.
    pub fn apply_batch_v2(&self, batch: &BatchProvenance, mutations: &[RowMutation]) -> Result<ApplyReceipt> {
        self.require_sync_writer()?;
        batch.scope.validate()?;
        self.ensure_baseline_receivable_v2(&batch.scope.workspace)?;
        if let Some(receipt) = self.apply_receipt_v2(&batch.batch_hash)? {
            ensure!(receipt.batch == *batch, "sync batch hash has different provenance");
            return Ok(receipt);
        }
        self.sync_atomic(|| {
            self.install_v2_migration(&SYNC_CAPTURE_MIGRATION)?;
            let eligible_batch: bool = self
                .conn()
                .prepare_cached("select not exists(select 1 from sync_excluded_batches_v2 where batch_hash = ?1)")?
                .query_row([batch.batch_hash], |r| r.get(0))?;
            let mut touched = BTreeMap::new();
            let mut previously_eligible = self.conn().prepare_cached(
                "select exists (select 1 from sync_retained_ops_v2 where op_id = ?1)
                   or exists (select 1 from sync_batch_ops_v2 b where b.op_id = ?1
                      and not exists (select 1 from sync_excluded_batches_v2 x where x.batch_hash = b.batch_hash))",
            )?;
            let mut contributions = self
                .conn()
                .prepare_cached("insert or ignore into sync_batch_ops_v2 (batch_hash, op_id) values (?1, ?2)")?;
            self.conn()
                .execute("insert into sync_receipts_v2 (batch_hash, receipt) values (?1, '')", [batch.batch_hash])?;
            for mutation in mutations {
                ensure!(
                    matches!(self.record_v2_mutation(mutation, false)?, V2Record::Recorded { .. }),
                    "sync batch row needs a verified baseline"
                );
                for op in &mutation.operations {
                    let key = op.id(&mutation.origin, &mutation.row);
                    if eligible_batch
                        && !touched.contains_key(&mutation.row)
                        && !previously_eligible.query_row([key.as_bytes()], |r| r.get::<_, bool>(0))?
                    {
                        touched.insert(&mutation.row, self.sync_row_state_v2(&mutation.row)?);
                    }
                    contributions.execute((batch.batch_hash, key.as_bytes()))?;
                }
            }
            let mut dirty_rows = BTreeSet::new();
            for (row, before) in touched {
                if !self.reconcile_sync_row_v2(row, &mut dirty_rows)? && self.sync_row_state_v2(row)? != before {
                    dirty_rows.insert(row.clone());
                    dirty_rows.extend(self.sync_linked_rows_v2(row)?);
                }
            }
            self.mark_sync_dirty(&dirty_rows)?;
            let receipt = ApplyReceipt { batch: batch.clone(), dirty_rows: dirty_rows.into_iter().collect() };
            self.conn().execute(
                "update sync_receipts_v2 set receipt = ?2 where batch_hash = ?1",
                (batch.batch_hash, serde_json::to_string(&receipt)?),
            )?;
            Ok(receipt)
        })
    }

    /// Move the portable portion of a local transaction under its durable envelope.
    /// Retain device-local fields and the full audit journal.
    pub fn associate_outbound_v2(
        &self,
        batch: &BatchProvenance,
        wire: &[RowMutation],
        export: impl Fn(Table, &Operation) -> Option<Operation>,
    ) -> Result<()> {
        if let Some(receipt) = self.apply_receipt_v2(&batch.batch_hash)? {
            ensure!(receipt.batch == *batch, "outbound batch provenance changed");
            return Ok(());
        }
        let transaction = wire.first().context("empty outbound batch")?.transaction;
        let (_, captured) = self.sync_outbox_transaction_v2(transaction)?.context("missing captured transaction")?;
        let captured = captured
            .into_iter()
            .map(|row| (row.mutation.row.clone(), row.mutation))
            .collect::<std::collections::BTreeMap<_, _>>();
        let receipt = ApplyReceipt { batch: batch.clone(), dirty_rows: Vec::new() };
        self.conn().execute(
            "insert into sync_receipts_v2 (batch_hash, receipt) values (?1, ?2)",
            (batch.batch_hash, serde_json::to_string(&receipt)?),
        )?;
        let mut attach = self.conn().prepare_cached("insert into sync_batch_ops_v2 values (?1, ?2)")?;
        let mut release =
            self.conn().prepare_cached("delete from sync_retained_ops_v2 where op_id = ?1 and source = 'local'")?;
        for mutation in wire {
            let local = captured.get(&mutation.row).context("missing captured outbound row")?;
            ensure!(local.origin == mutation.origin, "outbound row origin changed");
            let fields = mutation
                .operations
                .iter()
                .map(|op| match &op.change {
                    Change::Set { field, .. } | Change::Clear { field } => Some(field),
                    Change::Delete => None,
                })
                .collect::<BTreeSet<_>>();
            let mut attached = BTreeSet::new();
            for original in &local.operations {
                let Some(portable) = export(mutation.row.table(), original) else { continue };
                let field = match &portable.change {
                    Change::Set { field, .. } | Change::Clear { field } => Some(field),
                    Change::Delete => None,
                };
                let key = original.id(&local.origin, &local.row);
                if fields.contains(&None) || fields.contains(&field) {
                    release.execute([key.as_bytes()])?;
                }
                if mutation.operations.contains(&portable) && attached.insert(key.clone()) {
                    attach.execute((batch.batch_hash, key.as_bytes()))?;
                }
            }
            ensure!(attached.len() == mutation.operations.len(), "outbound operation was not captured locally");
        }
        Ok(())
    }

    fn retain_sync_contribution_v2(&self, mutation: &RowMutation, source: &str) -> Result<()> {
        let mut retain =
            self.conn().prepare_cached("insert or ignore into sync_retained_ops_v2 (op_id, source) values (?1, ?2)")?;
        for op in &mutation.operations {
            retain.execute((op.id(&mutation.origin, &mutation.row).as_bytes(), source))?;
        }
        Ok(())
    }

    /// Materialize through the same reducer used for a cut. An unanchored edit on a legacy
    /// row is retained without replacing the old row before verified baseline installation.
    fn reconcile_sync_row_v2(&self, row: &TypedRowId, dirty: &mut BTreeSet<TypedRowId>) -> Result<bool> {
        if !self.sync_has_origin_v2(row)? {
            return Ok(false);
        }
        let history = self.eligible_operations_v2(row)?;
        if !self.materialize_v2(row, &history)?.changed {
            return Ok(false);
        }
        dirty.insert(row.clone());
        dirty.extend(self.sync_linked_rows_v2(row)?);
        let doc = self.read_untracked(row.table(), row.id())?;
        self.replace_sync_parent_links_v2(row, doc.as_ref())?;
        dirty.extend(self.sync_linked_rows_v2(row)?);
        Ok(true)
    }

    fn replace_sync_parent_links_v2(&self, row: &TypedRowId, doc: Option<&Doc>) -> Result<()> {
        let child = (row.table().number(), row.id());
        self.conn()
            .prepare_cached("delete from sync_parent_links_v2 where child_tbl = ?1 and child_id = ?2")?
            .execute(child)?;
        let Some(doc) = doc else { return Ok(()) };
        let mut link =
            self.conn().prepare_cached("insert or ignore into sync_parent_links_v2 values (?1, ?2, ?3, ?4)")?;
        for (field, table_name) in krnl_core::parents::parents(row.table().name()) {
            let Some(id) = doc.get(*field).and_then(serde_json::Value::as_str) else { continue };
            let Some(parent) = krnl_core::table_number_of(id).and_then(Table::from_number) else { continue };
            if parent.name() == *table_name && krnl_core::id::is_id_of(id, parent) {
                link.execute((child.0, child.1, parent.number(), id))?;
            }
        }
        Ok(())
    }

    fn mark_sync_dirty<'a>(&self, rows: impl IntoIterator<Item = &'a TypedRowId>) -> Result<()> {
        self.install_v2_migration(&SYNC_CAPTURE_MIGRATION)?;
        let mut stmt = self.conn().prepare_cached("insert or replace into sync_dirty_v2 (tbl, id) values (?1, ?2)")?;
        for row in rows {
            stmt.execute((row.table().number(), row.id()))?;
        }
        Ok(())
    }

    /// Acknowledge exactly the observed generation so a concurrent update remains pending.
    pub fn acknowledge_sync_dirty_v2(&self, generation: i64) -> Result<bool> {
        if !self.has_v2_migration(&SYNC_CAPTURE_MIGRATION)? {
            return Ok(false);
        }
        Ok(self.conn().execute("delete from sync_dirty_v2 where generation = ?1", [generation])? > 0)
    }

    /// Tells the readers of `doc` that it changed, without writing it: a value worked out when the row is read (a
    /// formula, a rollup) changes when what it reads changes. Shared store code: any module may call it.
    /// TS: hub/server/engine/runtime.ts:1664 announceDatabaseRows and :1672 announceRelationSources.
    pub fn announce(&self, table: Table, doc: &Doc) -> Result<()> {
        track::note_write(self, table, None, Some(doc))
    }

    /// What this transaction has written so far, by scope and table.
    pub fn writes(&self) -> Scopes {
        let mut writes = self.writes.borrow().clone();
        self.deletions.borrow().announce(&mut writes);
        writes
    }

    /// Publish a change outside the database only after commit. The writer is still
    /// held, so a callback must never take the writer or wait for another transaction.
    pub fn on_commit(&self, publish: impl FnOnce() + 'static) {
        self.after_commit.borrow_mut().push(Box::new(publish));
    }

    /// Run `undo` if this transaction does not commit, for what a write keeps outside the database
    /// (a total held in memory, say), so a rolled-back write leaves no trace there either. Each runs
    /// once, the last one asked for first, while the writer lock is still held: so before any other
    /// write can see what it puts back, and so it must not write to this store itself.
    pub fn on_rollback(&self, undo: impl FnOnce() + 'static) {
        self.undo.borrow_mut().push(Box::new(undo));
    }

    fn tick(&self) -> Hlc {
        let clock = self.store.clock.lock().unwrap().now();
        if !self.records_legacy_ops() {
            self.last_hlc.set(Some(clock));
        }
        clock
    }

    /// A creation time later than every one this device has given, in milliseconds.
    fn created(&self) -> f64 {
        let mut last = self.store.last_created.lock().unwrap();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0;
        // Rounded to a microsecond so it survives a trip through JSON and JavaScript unchanged.
        let next = ((now.max(*last + 0.001)) * 1000.0).round() / 1000.0;
        *last = next;
        next
    }
}

/// What `DbLock::take`'s refusal says after the database's path when another process holds the lock.
/// The desktop app tells the person by these words, so they change only together with it.
pub const ALREADY_OPEN: &str = "is already open in another KRNL OS window or process";

/// How a refusal to open a database that a newer build has written begins (`migrate`). The desktop
/// app tells the person by these words, so they change only together with it.
pub const WRITTEN_BY_NEWER: &str = "this database was written by a newer KRNL OS";

/// A file held for the advisory lock taken on it (`File::lock`, `try_lock` or their shared forms),
/// which is unlocked before the file closes.
///
/// A close alone is not enough. A child process started from any thread holds a copy of every
/// descriptor from its fork until it runs its program, and such a lock belongs to the open file, not
/// to the descriptor: it would stay with the child's copy, and the next open here would be refused
/// as "already open". An unlock through any copy releases it for all of them.
pub struct LockedFile(std::fs::File);

impl LockedFile {
    /// Keep `file`, which the caller has just locked.
    pub fn new(file: std::fs::File) -> Self {
        LockedFile(file)
    }
}

impl Drop for LockedFile {
    fn drop(&mut self) {
        // A failed unlock leaves the release to the close, as before.
        self.0.unlock().ok();
    }
}

/// Hold the resolved name through swaps and first creation, then hold the actual database file
/// against hard-link aliases. Take the name lock before making a key on first launch.
pub struct DbLock {
    path: PathBuf,
    requested: PathBuf,
    identity: Vec<db_identity::IdentityLock>,
    // Held only for their locks.
    _file: LockedFile,
    _alias: Option<LockedFile>,
}

impl DbLock {
    pub fn take(db: &Path) -> Result<DbLock> {
        let path = krnl_keys::real_path(db)?;
        let file = Self::take_file(&path)?;
        let lock_file = database_sidecar(db, ".krnl-lock");
        // Older releases could hold a lock named after a file link instead of its target.
        let alias = if krnl_keys::real_path(&lock_file)? != database_sidecar(&path, ".krnl-lock") {
            Some(Self::take_file(db)?)
        } else {
            None
        };
        let mut lock = DbLock { path, requested: db.to_owned(), identity: Vec::new(), _file: file, _alias: alias };
        if let Some(file) = db_identity::IdentityLock::take(lock.path(), false, &lock.identity)? {
            lock.identity.push(file);
        }
        Ok(lock)
    }

    fn take_file(db: &Path) -> Result<LockedFile> {
        let name = database_sidecar(db, ".krnl-lock");
        let mut options = std::fs::OpenOptions::new();
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let file = options
            .create(true)
            .truncate(false)
            .write(true)
            .open(&name)
            .with_context(|| format!("opening {}", name.display()))?;
        match file.try_lock() {
            Ok(()) => Ok(LockedFile::new(file)),
            Err(std::fs::TryLockError::WouldBlock) => {
                bail!("{} {ALREADY_OPEN}", db.display())
            }
            Err(std::fs::TryLockError::Error(e)) => Err(e).with_context(|| format!("locking {}", db.display())),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Hold the current file after a replacement too, keeping the old inode protected until close.
    pub fn protect_replacement(&mut self) -> Result<()> {
        if let Some(file) = db_identity::IdentityLock::take(self.path(), true, &self.identity)? {
            self.identity.push(file);
        }
        Ok(())
    }

    /// Refuse a writable open under either name until an interrupted install is resolved.
    pub fn check_interrupted(&self) -> Result<()> {
        check_interrupted(&self.path)?;
        if self.requested != self.path {
            check_interrupted(&self.requested)?;
        }
        Ok(())
    }
}

fn database_sidecar(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// Where an interrupted replacement records its rollback copy.
pub fn import_sentinel(db: &Path) -> PathBuf {
    database_sidecar(db, ".importing")
}

pub fn check_interrupted(db: &Path) -> Result<()> {
    let sentinel = import_sentinel(db);
    let meta = match sentinel.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("checking {}", sentinel.display())),
        Ok(meta) => meta,
    };
    let kept = (meta.is_file() && meta.len() <= 64 * 1024)
        .then(|| std::fs::read(&sentinel).ok())
        .flatten()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|note| note["rollback"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "(unreadable)".into());
    bail!(
        "an import or compaction into {} was interrupted, so it is not opened. The rollback copy is at {kept}. \
         Resolve the interrupted replacement before removing {}",
        db.display(),
        sentinel.display(),
    )
}

type SyncWriteCheck = dyn Fn(&Write<'_>, i64, Vec<CapturedV2Mutation>) -> Result<()> + Send + Sync;

pub struct Store {
    path: PathBuf,
    key: [u8; 32],
    sync_mode: SyncMode,
    record_legacy_ops: bool,
    device: String,
    clock: Mutex<Clock>,
    last_created: Mutex<f64>,
    writer: Mutex<Connection>,
    /// Held by whoever is next to have `writer`. Only `Store::writer` takes either.
    next_writer: Mutex<()>,
    /// How often somebody came to be next.
    #[cfg(test)]
    came_next: std::sync::atomic::AtomicUsize,
    /// Declared after `writer`, whose WAL hook points at it.
    changed_pages: std::sync::OnceLock<Box<changed_pages::Watch>>,
    /// Set by `close_writes`, under the writer's lock: no write starts after.
    writes_closed: std::sync::atomic::AtomicBool,
    /// Declared before `_lock`: the readers close before the lock is released.
    readers: readers::Readers,
    sync_write_check: Mutex<Option<std::sync::Arc<SyncWriteCheck>>>,
    /// What moving an older workspace's search words has to remember between its steps (`Store::move_search_on`).
    search_repeats: Mutex<search::words::Repeats>,
    // Released after the SQLite connections close.
    _lock: DbLock,
}

fn configure_journal(writer: &Connection, path: &Path, mode: JournalMode) -> Result<bool> {
    match mode {
        JournalMode::Local | JournalMode::Full => {
            if matches!(mode, JournalMode::Full) {
                ops::ensure_complete_legacy_history(writer)?;
            }
            ops::note_local_journal_open(writer)?;
            Ok(true)
        }
        JournalMode::Hosted { new } => {
            if new {
                ops::confirm_hosted_journal(writer, path)?;
            }
            if !ops::legacy_history_incomplete(writer)? && ops::has_sync_enrollment(writer, path)? {
                return Ok(true);
            }
            Ok(!ops::enable_hosted_compaction(writer)?)
        }
        JournalMode::Preserve => Ok(true),
        JournalMode::Confirm => {
            ops::confirm_hosted_journal(writer, path)?;
            Ok(true)
        }
        JournalMode::Prune => {
            ops::check_prune_eligibility(writer, path)?;
            Ok(false)
        }
    }
}

/// How a write refused after `Store::close_writes` fails.
pub const WRITES_CLOSED: &str = "the store takes no more writes: it is stopping";

#[derive(Clone, Copy)]
enum JournalMode {
    Local,
    Full,
    Hosted { new: bool },
    Preserve,
    Confirm,
    Prune,
}

#[cfg(any(test, feature = "testkit"))]
pub mod test_support;

impl Store {
    /// Open (or create) the database at `path` with `key`. Fails if the file exists and the key is
    /// wrong, or if another process has it open.
    pub fn open(path: &Path, key: &[u8; 32]) -> Result<Store> {
        Store::open_locked(DbLock::take(path)?, path, key)
    }

    /// Open a store with the full journal for the parked sync protocol and its fixtures.
    pub fn open_with_legacy_ops(path: &Path, key: &[u8; 32]) -> Result<Store> {
        Self::try_open_mode(DbLock::take(path)?, path, key, JournalMode::Full, false).map_err(|(_lock, e)| e)
    }

    /// Open the database whose lock the caller already holds.
    pub fn open_locked(lock: DbLock, path: &Path, key: &[u8; 32]) -> Result<Store> {
        Self::try_open_locked(lock, path, key).map_err(|(_lock, e)| e)
    }

    /// Only hosted serving opts into compact journalling. It backfills after the listener binds.
    pub fn open_for_serving(lock: DbLock, path: &Path, key: &[u8; 32], hosted: bool) -> Result<Store> {
        let mode = if hosted {
            let new = krnl_keys::database_is_new(lock.path())?;
            if new {
                ensure!(
                    !ops::has_sibling_peer(lock.path())?,
                    "a workspace with a sync profile or peer database cannot open in hosted mode"
                );
            }
            JournalMode::Hosted { new }
        } else {
            JournalMode::Local
        };
        Self::try_open_mode(lock, path, key, mode, hosted).map_err(|(_lock, e)| e)
    }

    /// Record an operator's confirmation under the stopped workspace lock.
    pub fn confirm_hosted_single_writer(lock: DbLock, path: &Path, key: &[u8; 32]) -> Result<()> {
        Self::try_open_mode(lock, path, key, JournalMode::Confirm, true).map(drop).map_err(|(_lock, e)| e)
    }

    /// Offline pruning requires a database previously opened in hosted compact mode.
    pub fn open_for_pruning(lock: DbLock, path: &Path, key: &[u8; 32]) -> Result<Store> {
        Self::try_open_mode(lock, path, key, JournalMode::Prune, false).map_err(|(_lock, e)| e)
    }

    /// Open the database, returning the lock on failure so the caller can roll back under it.
    pub fn try_open_locked(
        lock: DbLock,
        path: &Path,
        key: &[u8; 32],
    ) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        Self::try_open_mode(lock, path, key, JournalMode::Local, false)
    }

    /// Validate the file placed by the installer, while it still owns the rollback marker and lock.
    pub fn try_open_installed(
        lock: DbLock,
        key: &[u8; 32],
        hosted: bool,
    ) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        let mode = if hosted { JournalMode::Hosted { new: false } } else { JournalMode::Local };
        Self::try_open_database(lock, key, mode, hosted)
    }

    /// Validate an offline compaction without changing its journal mode.
    pub fn try_open_compacted(lock: DbLock, key: &[u8; 32]) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        Self::try_open_database(lock, key, JournalMode::Preserve, true)
    }

    fn try_open_mode(
        lock: DbLock,
        path: &Path,
        key: &[u8; 32],
        journal_mode: JournalMode,
        defer_backfill: bool,
    ) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        let checked = (|| {
            ensure!(krnl_keys::real_path(path)? == lock.path(), "the database path does not match its lock");
            lock.check_interrupted()?;
            if path != lock.path() && path != lock.requested {
                check_interrupted(path)?;
            }
            if matches!(journal_mode, JournalMode::Confirm | JournalMode::Prune) {
                ensure!(
                    !krnl_keys::database_is_new(lock.path())?,
                    "no workspace database at {}",
                    lock.path().display()
                );
            }
            Ok(())
        })();
        if let Err(error) = checked {
            return Err((lock, error));
        }
        Self::try_open_database(lock, key, journal_mode, defer_backfill)
    }

    fn try_open_database(
        lock: DbLock,
        key: &[u8; 32],
        journal_mode: JournalMode,
        defer_backfill: bool,
    ) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        Self::try_open_with(lock, key, SyncMode::Full, journal_mode, defer_backfill, |path| {
            if matches!(journal_mode, JournalMode::Hosted { new: false } | JournalMode::Confirm | JournalMode::Prune) {
                let reader = open_sqlite(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                unlock_connection(&reader, key)?;
                let has_meta: bool = reader.query_row(
                    "select exists(select 1 from sqlite_schema where type = 'table' and name = 'meta')",
                    [],
                    |r| r.get(0),
                )?;
                ensure!(has_meta, "the database has no workspace metadata");
                if matches!(journal_mode, JournalMode::Prune) {
                    ops::check_prune_eligibility(&reader, path)?;
                } else {
                    ensure!(
                        !ops::has_peer_attachment(&reader, path)?,
                        "a workspace with a sync profile or peer database cannot open in hosted mode"
                    );
                }
            }
            let writer = connect(path, key)?;
            migrate(&writer)?;
            Ok(writer)
        })
    }

    fn try_open_with(
        mut lock: DbLock,
        key: &[u8; 32],
        sync_mode: SyncMode,
        journal_mode: JournalMode,
        defer_backfill: bool,
        connect_writer: impl FnOnce(&Path) -> Result<Connection>,
    ) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        if let Err(error) = lock.protect_replacement() {
            return Err((lock, error));
        }
        let path = lock.path();
        let open = || -> Result<_> {
            let writer = connect_writer(path)?;
            // Saving a large page touches more than the default 2 MiB of pages, which then had to be read and
            // decrypted again and again within one write. It takes the memory only when it needs it.
            writer.pragma_update(None, "cache_size", -8192)?;
            let record_legacy_ops = configure_journal(&writer, path, journal_mode)?;
            if !record_legacy_ops && !defer_backfill {
                ops::backfill_legacy_history(&writer)?;
            }
            let device = device_id(&writer)?;
            let device_number = u64::from_str_radix(&device, 16)?;
            let mut clock = Clock::new(device_number);
            // Never hand out a clock reading below one already in the log (the wall clock may have gone back).
            if let Some(h) = ops::latest_legacy_clock(&writer)? {
                clock.observe(h);
            }
            if let Some(h) = ops::compact_clock(&writer)? {
                clock.observe(h);
            }
            if let Some(h) = ops::sync_clock_v2(&writer)? {
                clock.observe(h);
            }
            // The newest creation time in any table, so a row made after a restart sorts after every other.
            let union = Table::ALL
                .iter()
                .map(|t| format!("select max(created) c from {}", t.name()))
                .collect::<Vec<_>>()
                .join(" union all ");
            let last_created: f64 = writer
                .query_row(&format!("select max(c) from ({union})"), [], |r| r.get::<_, Option<f64>>(0))?
                .unwrap_or(0.0);
            Ok((writer, device, clock, last_created, record_legacy_ops))
        };
        let (writer, device, clock, last_created, record_legacy_ops) = match open() {
            Ok(opened) => opened,
            Err(e) => return Err((lock, e)),
        };
        let path = path.to_owned();
        Ok(Store {
            path,
            key: *key,
            sync_mode,
            record_legacy_ops,
            device,
            clock: Mutex::new(clock),
            last_created: Mutex::new(last_created),
            writer: Mutex::new(writer),
            next_writer: Mutex::new(()),
            #[cfg(test)]
            came_next: std::sync::atomic::AtomicUsize::new(0),
            changed_pages: std::sync::OnceLock::new(),
            writes_closed: std::sync::atomic::AtomicBool::new(false),
            readers: readers::Readers::new(readers::count(None)),
            sync_write_check: Mutex::new(None),
            search_repeats: Mutex::default(),
            _lock: lock,
        })
    }

    /// Close the database and return its lock for the caller to hold during further checks.
    pub fn into_lock(self) -> DbLock {
        self._lock
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Keep no more than `most` readers, for a program that serves few people. Each holds a copy of the whole schema
    /// and pages of its own, 1.8 MB in all.
    pub fn with_readers_at_most(mut self, most: usize) -> Store {
        self.readers = readers::Readers::new(readers::count(Some(most)));
        self
    }

    /// How many reads this store runs at once without waiting: the readers it keeps open. A caller with many reads
    /// to make (a batch of calls) gains nothing from starting more at once than this.
    pub fn readers(&self) -> usize {
        self.readers.count()
    }

    /// A secret of this install's own, for `label`: HMAC-SHA256 of the label under the database key.
    /// Only a process holding that key (the OS keychain's, or krnl-serve's `--key-hex`) can make it,
    /// it is the same after every restart, and no label's secret tells anything of the key or of
    /// another label's.
    pub fn derive_secret(&self, label: &str) -> [u8; 32] {
        use hmac::Mac;
        let mut mac =
            <hmac::Hmac<sha2::Sha256> as hmac::Mac>::new_from_slice(&self.key).expect("HMAC takes a key of any length");
        mac.update(label.as_bytes());
        mac.finalize().into_bytes().into()
    }

    /// Take the writer, in turn. A `Mutex` can go back to the thread that has just let go of it before one that waits
    /// has woken, so a loop of short writes (the end of a big upload) would shut everybody else out until it ended.
    /// Here whoever waits for the writer holds `next_writer`, and the loop queues behind it. Always in this order:
    /// nothing that holds the writer may ask for `next_writer`.
    fn writer(&self) -> std::sync::MutexGuard<'_, Connection> {
        let _next = self.next_writer.lock().unwrap_or_else(|e| e.into_inner());
        #[cfg(test)]
        self.came_next.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.writer.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Take no more writes, after the one in progress (if any) has committed or rolled back: it takes
    /// the writer's lock, so it waits for that write, and every write after it is refused
    /// (`WRITES_CLOSED`). Blocks. A process calls it right before its final checkpoint, so nothing
    /// commits to the WAL once the checkpoint has begun, whichever path the write came from.
    pub fn close_writes(&self) {
        let _writer = self.writer();
        self.writes_closed.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Note from now on which pages each write changes (`changed_pages`). A second call changes nothing.
    pub fn watch_pages(&self) -> Result<()> {
        let writer = self.writer();
        if self.changed_pages.get().is_none() {
            let watch = changed_pages::Watch::start(&writer)?;
            // The writer's lock is held, so nobody else has set it since.
            let _ = self.changed_pages.set(watch);
        }
        Ok(())
    }

    fn page_watch(&self) -> Result<&changed_pages::Watch> {
        Ok(self.changed_pages.get().context("the store does not watch its pages")?)
    }

    /// Run `f` between two writes and say which moment that was. A read transaction that `f` starts sees
    /// everything `pages_changed_since` counts up to this mark and nothing after it. Fails (`PagesUnknown`), once, when the
    /// pages changed since earlier marks are not all known: a mark taken after that is good again.
    pub fn between_writes<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<(PageMark, T)> {
        let writer = self.writer();
        let mark = self.page_watch()?.mark(&writer)?;
        Ok((mark, f()?))
    }

    /// The pages of the database file changed after `mark`, by any write since.
    pub fn pages_changed_since(&self, mark: PageMark) -> Result<Vec<u32>> {
        Ok(self.page_watch()?.since(mark))
    }

    /// Run `fold` between two writes. In it the connection `other` folds the log into the database file and then
    /// takes the write lock, as a write fence does. The pages changed before it stay known (`Watch::folding`).
    pub fn folding_log<T>(&self, other: &Connection, fold: impl FnOnce() -> Result<T>) -> Result<T> {
        let writer = self.writer();
        match self.changed_pages.get() {
            Some(watch) => watch.folding(&writer, other, fold),
            None => fold(),
        }
    }

    /// Whether nothing was written after `mark` but when someone was last seen (`Write::note_seen`).
    pub fn only_seen_since(&self, mark: PageMark) -> Result<bool> {
        let writer = self.writer();
        self.page_watch()?.only_seen_since(&writer, mark)
    }

    /// Drop what was noted up to `mark`. No caller asks about a moment before it again.
    pub fn forget_pages(&self, mark: PageMark) -> Result<()> {
        self.page_watch()?.forget(mark);
        Ok(())
    }

    /// Whether `close_writes` has run.
    pub fn writes_closed(&self) -> bool {
        self.writes_closed.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// This device's id in the change log (64 random bits, hex).
    pub fn device(&self) -> &str {
        &self.device
    }

    /// Run `f` in a read-only snapshot.
    pub fn read<T>(&self, f: impl FnOnce(&Read) -> Result<T>) -> Result<T> {
        self.read_tracked(f).map(|(v, _)| v)
    }

    /// Run `f` in a read-only snapshot, and say what it read. A walk that met a row it could not load
    /// fails the read with that error, whatever `f` made of the rows before it: a partial answer is
    /// never given as the whole one. TS: a failed query throws.
    pub fn read_tracked<T>(&self, f: impl FnOnce(&Read) -> Result<T>) -> Result<(T, Scopes)> {
        let mut lease = self.readers.take(|| connect_with_sync(&self.path, &self.key, self.sync_mode))?;
        let conn = lease.conn();
        conn.execute_batch("begin deferred")?;
        let read = Read::new(conn, self.record_legacy_ops);
        let out = f(&read);
        let reads = read.reads.into_inner();
        let out = match read.broken.into_inner() {
            Some(e) => Err(e),
            None => out,
        };
        // A read transaction has nothing to keep, so it always ends with a rollback.
        // A reader whose transaction did not end is closed rather than lent again.
        if conn.execute_batch("rollback").is_ok() {
            lease.keep();
        }
        out.map(|v| (v, reads))
    }

    /// Install the shared profile's precommit check. It runs in the app transaction.
    pub fn set_sync_write_check(
        &self,
        check: impl Fn(&Write<'_>, i64, Vec<CapturedV2Mutation>) -> Result<()> + Send + Sync + 'static,
    ) {
        *self.sync_write_check.lock().unwrap() = Some(std::sync::Arc::new(check));
    }

    /// Run `f` in a write transaction, committed if it returns Ok and rolled back otherwise.
    pub fn write<T>(&self, f: impl FnOnce(&Write) -> Result<T>) -> Result<T> {
        self.write_tracked(f).map(|(v, _)| v)
    }

    /// Run `f` in a write transaction, and say what it wrote once it has committed. A walk inside it
    /// that met a row it could not load rolls the whole write back with that error, even when `f`
    /// returned Ok: what it changed was decided on a walk that stopped short (a removal that missed
    /// a key, say). TS: a failed query throws and the mutation rolls back.
    pub fn write_tracked<T>(&self, f: impl FnOnce(&Write) -> Result<T>) -> Result<(T, Scopes)> {
        let conn = self.writer();
        // A read made inside this write takes a reader at once rather than wait for one.
        let _holding = readers::Holding::new();
        if self.writes_closed() {
            bail!(WRITES_CLOSED);
        }
        // Retry if the previous rollback failed.
        if !conn.is_autocommit() {
            conn.execute_batch("rollback")?;
        }
        conn.execute_batch("begin immediate")?;
        // Declared before `w`, so it drops after the undo callbacks and before the writer is released.
        let _rollback = RollbackOpenTransaction(&conn);
        let changes = conn.total_changes();
        let w = Write {
            read: Read { under_way: None, ..Read::new(&conn, self.record_legacy_ops) },
            store: self,
            writes: RefCell::default(),
            deletions: RefCell::default(),
            undo: RefCell::default(),
            after_commit: RefCell::default(),
            committed: std::cell::Cell::new(false),
            sync_transaction: std::cell::OnceCell::new(),
            local_projection: std::cell::Cell::new(false),
            last_hlc: std::cell::Cell::new(None),
            seen: std::cell::Cell::new(0),
            acting: std::cell::OnceCell::new(),
        };
        let ran = f(&w).and_then(|value| {
            if let Some(hlc) = w.last_hlc.get() {
                ops::remember_clock(&conn, hlc)?;
            }
            if let (Some(id), Some(check)) = (w.sync_transaction.get(), self.sync_write_check.lock().unwrap().clone()) {
                if let Some((seq, rows)) = w.sync_outbox_transaction_v2(*id)? {
                    check(&w, seq, rows)?;
                }
            }
            Ok(value)
        });
        let ran = match w.read.broken.take() {
            Some(e) => Err(e),
            None => ran,
        };
        let value = ran?;
        let writes = w.writes();
        // Only a WAL hook could fail after committing, and the store's (`changed_pages`) never does.
        // SQLite counted every row this transaction changed, by whatever way. If `note_seen` made them all, it did nothing else.
        let watch =
            self.changed_pages.get().filter(|_| w.seen.get() > 0 && conn.total_changes() - changes == w.seen.get());
        if let Some(watch) = watch {
            watch.only_seen(&conn)?;
        }
        let committed = conn.execute_batch("commit");
        if let Some(watch) = watch {
            watch.ended();
        }
        committed?;
        w.committed.set(true);
        for publish in w.after_commit.take() {
            publish();
        }
        Ok((value, writes))
    }
}

/// An error or panic can leave the transaction open. Release SQLite's write lock
/// before a checkpoint or another connection needs it.
struct RollbackOpenTransaction<'a>(&'a Connection);

impl Drop for RollbackOpenTransaction<'_> {
    fn drop(&mut self) {
        if !self.0.is_autocommit() {
            if let Err(error) = self.0.execute_batch("rollback") {
                let sqlite_code = error.sqlite_error_code();
                tracing::error!(?sqlite_code, "Could not roll back the write transaction");
            }
        }
    }
}

#[derive(Clone, Copy)]
enum SyncMode {
    Full,
    #[cfg(any(test, feature = "testkit"))]
    Off,
}

fn connect(path: &Path, key: &[u8; 32]) -> Result<Connection> {
    connect_with_sync(path, key, SyncMode::Full)
}

/// Open a SQLite connection after SQLCipher has finished initialising.
/// Use this for unkeyed connections too, because any connection can initialise SQLite.
pub fn open_sqlite(path: &Path, flags: OpenFlags) -> Result<Connection> {
    // SQLite can report that it is ready before its SQLCipher initialisation hook returns.
    static INITIALISED: OnceLock<i32> = OnceLock::new();
    // SAFETY: SQLite exposes this call for process-wide initialisation. All callers wait for it.
    let status = *INITIALISED.get_or_init(|| unsafe { ffi::sqlite3_initialize() });
    if status != ffi::SQLITE_OK {
        return Err(rusqlite::Error::SqliteFailure(ffi::Error::new(status), None)).context("initialising SQLCipher");
    }
    Connection::open_with_flags(path, flags).with_context(|| format!("opening {}", path.display()))
}

fn connect_with_sync(path: &Path, key: &[u8; 32], sync_mode: SyncMode) -> Result<Connection> {
    let conn = open_sqlite(path, OpenFlags::default())?;
    configure_connection(&conn, key, sync_mode)?;
    Ok(conn)
}

/// Open a SQLCipher database with the store's durability settings and no workspace schema.
pub fn open_encrypted_connection(path: &Path, key: &[u8; 32]) -> Result<Connection> {
    let conn = open_sqlite(path, OpenFlags::default())?;
    configure_encrypted_connection(&conn, key, SyncMode::Full)?;
    Ok(conn)
}

fn unlock_connection(conn: &Connection, key: &[u8; 32]) -> Result<()> {
    // A raw key (x'..'): no passphrase derivation, the key from the keychain is already random.
    conn.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(key)))?;
    // Any read fails here when the key is wrong ("file is not a database").
    conn.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, i64>(0))
        .context("the database key does not open this file")?;
    Ok(())
}

fn configure_connection(conn: &Connection, key: &[u8; 32], sync_mode: SyncMode) -> Result<()> {
    configure_encrypted_connection(conn, key, sync_mode)?;
    // The triggers of the search indexes and of the library call them on every write (search.rs, pages.rs).
    search::register(conn)?;
    pages::register(conn)?;
    keep_statements(conn)
}

/// Compiling a statement can cost more than running it, and one screen asks for more of them than the 16 that are kept
/// by default.
const STATEMENTS: usize = 128;

/// Keep compiled statements, and use them as they are for any value. SQLite would otherwise compile many of them again
/// for each new value, as another plan may suit it better. Ours name their index, and nothing has gathered the
/// statistics it would choose by.
fn keep_statements(conn: &Connection) -> Result<()> {
    conn.set_prepared_statement_cache_capacity(STATEMENTS);
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_ENABLE_QPSG, true)?;
    Ok(())
}

fn configure_encrypted_connection(conn: &Connection, key: &[u8; 32], sync_mode: SyncMode) -> Result<()> {
    unlock_connection(conn, key)?;
    // Production syncs the log on every commit so an acknowledged write survives a power cut.
    let synchronous = match sync_mode {
        SyncMode::Full => "full",
        #[cfg(any(test, feature = "testkit"))]
        SyncMode::Off => "off",
    };
    conn.pragma_update(None, "synchronous", synchronous)?;
    // The log starts again in the same file and never gets shorter by itself. A backup during heavy writing can
    // make it as large as the database, on a disk with no room for two, so it goes back to 16 MiB afterwards.
    conn.execute_batch(
        "pragma journal_mode = wal;
         pragma journal_size_limit = 16777216;
         pragma foreign_keys = on;
         pragma busy_timeout = 5000;
         pragma temp_store = memory;",
    )?;
    Ok(())
}

/// `user_version` once migrations are recorded by name. A build from before that counted them in
/// `user_version` (1 to 3) and refuses a file above its count, so it never misreads this one.
const NAMED: i64 = 1000;

const SYNC_CAPTURE_MIGRATION: schema::Migration = schema::Migration {
    name: "sync/001-write-capture-v2",
    sql: "create table sync_outbox_v2 (
              seq integer primary key autoincrement,
              transaction_id blob not null unique check (length(transaction_id) = 16)
          );
          create table sync_outbox_rows_v2 (
              seq integer not null references sync_outbox_v2,
              tbl integer not null,
              id text not null,
              mutation text not null,
              primary key (seq, tbl, id)
          ) without rowid;
          create table sync_retained_ops_v2 (
              op_id blob not null references sync_journal_v2 (op_id),
              source text not null check (source in ('local', 'baseline')),
              primary key (op_id, source)
          ) without rowid;
          create table sync_receipts_v2 (
              batch_hash blob primary key check (length(batch_hash) = 32), receipt text not null
          ) without rowid;
          create table sync_batch_ops_v2 (
              batch_hash blob not null references sync_receipts_v2,
              op_id blob not null references sync_journal_v2 (op_id),
              primary key (batch_hash, op_id)
          ) without rowid;
          create index sync_batch_ops_v2_by_op on sync_batch_ops_v2 (op_id, batch_hash);
          create table sync_excluded_batches_v2 (
              batch_hash blob primary key check (length(batch_hash) = 32)
          ) without rowid;
          create table sync_parent_links_v2 (
              child_tbl integer not null, child_id text not null,
              parent_tbl integer not null, parent_id text not null,
              primary key (child_tbl, child_id, parent_tbl, parent_id)
          ) without rowid;
          create index sync_parent_links_v2_by_parent on sync_parent_links_v2 (parent_tbl, parent_id);
          create table sync_dirty_v2 (
              generation integer primary key autoincrement,
              tbl integer not null,
              id text not null,
              unique (tbl, id)
          );",
};

const SYNC_PROJECTION_MIGRATION: schema::Migration = schema::Migration {
    name: "sync/004-projection-fields-v2",
    sql: "create table sync_projection_fields_v2 (
              tbl integer not null, id text not null, field text not null, shared_value text,
              primary key (tbl, id, field)
          ) without rowid;",
};

const SYNC_MIGRATIONS: &[&schema::Migration] = &[
    &SYNC_CAPTURE_MIGRATION,
    &sync_seed::MIGRATION,
    &sync_rebuild::MIGRATION,
    &SYNC_PROJECTION_MIGRATION,
    &sync_authority_store::MIGRATION,
    &docs::OUTBOX_PLAN_MIGRATION,
];

/// Return the schema version if this build understands the migrations the database has run.
/// This also works on a read-only snapshot before the backup is published.
pub fn check_schema_compatibility(conn: &Connection) -> Result<i64> {
    schema_state(conn).map(|(version, _)| version)
}

/// Whether opening an existing database would upgrade its schema, or serving it would soon after
/// (`Store::move_search_on`). The desktop takes a copy first.
pub fn needs_upgrade(conn: &Connection) -> Result<bool> {
    let (version, ran) = schema_state(conn)?;
    Ok(version != NAMED || schema::migrations().chain([&search::words::MIGRATION]).any(|m| !ran.contains(m.name)))
}

fn schema_state(conn: &Connection) -> Result<(i64, HashSet<String>)> {
    let version: i64 = conn.query_row("pragma user_version", [], |r| r.get(0))?;
    if !matches!(version, 0..=3 | NAMED) {
        bail!("{WRITTEN_BY_NEWER} (schema {version})");
    }
    let named: bool = conn.query_row(
        "select exists (select 1 from sqlite_schema where type = 'table' and name = 'migrations' collate nocase)",
        [],
        |r| r.get(0),
    )?;
    if !named {
        return Ok((version, HashSet::new()));
    }
    let ran: HashSet<String> =
        conn.prepare("select name from migrations")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    let known: HashSet<&str> = schema::migrations()
        .chain(SYNC_MIGRATIONS.iter().copied())
        .chain([&search::words::MIGRATION])
        .map(|m| m.name)
        .collect();
    if let Some(name) = ran.iter().find(|n| !known.contains(n.as_str())) {
        bail!("{WRITTEN_BY_NEWER} (it has run {name}, which this build does not know)");
    }
    Ok((version, ran))
}

/// Make the schema of a fresh database in one go (`schema/fresh.rs`), then run what is newer. Upgrades
/// commit each migration with its record.
fn migrate(conn: &Connection) -> Result<()> {
    let (version, mut ran) = schema_state(conn)?;
    conn.execute_batch(
        "create table if not exists migrations (name text primary key, at real not null) without rowid",
    )?;
    // Made before migrations had names: it ran the first `version` of the slice's.
    if (1..=3).contains(&version) {
        conn.execute_batch("begin immediate")?;
        for m in schema::counted().iter().take(version as usize) {
            conn.execute("insert or ignore into migrations (name, at) values (?1, ?2)", (m.name, now_ms()))?;
            ran.insert(m.name.to_owned());
        }
        conn.execute_batch(&format!("pragma user_version = {NAMED}; commit"))?;
    }
    // Counted databases and databases with an existing schema keep the upgrade path.
    let fresh = version == 0
        && ran.is_empty()
        && conn.query_row(
            "select not exists(select 1 from sqlite_schema where type in ('table', 'view') and name <> 'migrations')",
            [],
            |r| r.get::<_, bool>(0),
        )?;
    if fresh {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        let made = schema::fresh::run(&tx)?;
        for m in schema::migrations().filter(|m| !made.contains(m.name)) {
            apply_migration(&tx, m, false)?;
        }
        search::words::start_new(&tx)?;
        tx.pragma_update(None, "user_version", NAMED)?;
        tx.commit()?;
        return Ok(());
    }
    for m in schema::migrations().filter(|m| !ran.contains(m.name)) {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        apply_migration(&tx, m, !ran.is_empty())?;
        tx.commit()?;
    }
    if version != NAMED {
        conn.pragma_update(None, "user_version", NAMED)?;
    }
    Ok(())
}

fn apply_migration(conn: &Connection, m: &schema::Migration, existing: bool) -> Result<()> {
    (|| -> Result<()> {
        conn.execute_batch(schema::deletions::sql(conn, m)?)?;
        sign_in::adopt(conn, m.name, existing)?;
        match m.name {
            schema::normalize_text::NAME => schema::normalize_text::run(conn)?,
            schema::normalize_text::SKIP_KEYS => ops::ignore_legacy_nul_keys(conn)?,
            schema::alert_keys::SCOPED => schema::alert_keys::forget_journal(conn)?,
            _ => {}
        }
        conn.execute("insert into migrations (name, at) values (?1, ?2)", (m.name, now_ms()))?;
        Ok(())
    })()
    .with_context(|| format!("migration {}", m.name))
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// The device's id, made on first open.
fn device_id(conn: &Connection) -> Result<String> {
    let found: Option<String> =
        conn.query_row("select value from meta where key = 'device'", [], |r| r.get(0)).optional()?;
    if let Some(d) = found {
        return Ok(d);
    }
    let d = format!("{:016x}", rand::random::<u64>());
    conn.execute("insert into meta (key, value) values ('device', ?1)", [&d])?;
    Ok(d)
}

#[cfg(test)]
pub(crate) fn temp_db(name: &str) -> (test_support::TempDir, PathBuf) {
    let dir = test_support::test_dir(&format!("krnl-store-test-{name}-"));
    let path = dir.path().join("krnl.db");
    (dir, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::SCHEMAS;
    use krnl_core::{access::Viewer, new_id};
    use serde_json::json;

    /// One screen reads many tables through many indexes, for one value after another.
    #[test]
    fn a_statement_is_compiled_once_whatever_it_is_asked_for() {
        let (_dir, path) = temp_db("statements");
        let store = Store::open_for_test(&path, &[3u8; 32]).unwrap();
        let once = |compiled: Vec<String>| {
            let kinds: std::collections::BTreeSet<_> = compiled.iter().collect();
            assert_eq!(compiled.len(), kinds.len(), "compiled again: {compiled:#?}");
            kinds.len()
        };
        let values =
            || [json!(new_id(Table::Users)), json!(new_id(Table::Users)), json!(1), json!(7), json!(true), json!(null)];
        let anyone = Viewer { user_id: "u".into(), memberships: Default::default() };
        for index in SCHEMAS.iter().flat_map(|s| s.indexes) {
            let compiled = test_support::compiled(&store, |r| {
                for value in values() {
                    let range = index.eq(index.fields()[0], value);
                    r.walk(&range, Order::Desc, None)?.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, 9);
                }
                Ok(())
            });
            assert!(once(compiled.unwrap()) > 0, "{}", index.name());
        }
        let compiled = test_support::compiled(&store, |r| {
            for table in Table::ALL.iter().chain(&Table::ALL) {
                r.get(*table, &new_id(*table))?;
            }
            Ok(())
        });
        assert!(once(compiled.unwrap()) >= Table::ALL.len());
    }

    // A child process started while the store is open keeps copies of its lock files until it runs its
    // program. Closing the store must release the locks all the same, or the next open is refused.
    #[cfg(unix)]
    #[test]
    fn a_closed_store_opens_again_while_a_child_process_holds_its_descriptors() {
        let (_dir, path) = temp_db("lock-fork");
        let store = Store::open(&path, &[3u8; 32]).unwrap();
        let child = test_support::ForkedChild::start();
        drop(store);
        let again = Store::open(&path, &[3u8; 32]).map(drop);
        let lock = DbLock::take(&path).map(drop);
        drop(child);
        again.unwrap();
        lock.unwrap();
    }

    // The same through a link to the database, which takes a second name lock (`DbLock::take`).
    #[cfg(unix)]
    #[test]
    fn a_lock_taken_through_a_link_is_released_while_a_child_process_holds_its_descriptors() {
        let (dir, path) = temp_db("lock-fork-link");
        drop(Store::open(&path, &[3u8; 32]).unwrap());
        let link = dir.path().join("link.db");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        let lock = DbLock::take(&link).unwrap();
        assert!(lock._alias.is_some());
        let child = test_support::ForkedChild::start();
        drop(lock);
        let again = DbLock::take(&link).map(drop);
        drop(child);
        again.unwrap();
    }

    /// The store lends its readers again rather than open a SQLCipher connection for each read, and a read inside
    /// a write takes one at once. How many at once share them is tested in readers.rs.
    #[test]
    fn reads_one_after_another_share_one_kept_reader() {
        let (_dir, path) = temp_db("readers");
        let store = Store::open(&path, &[3u8; 32]).unwrap();
        for _ in 0..50 {
            store
                .read(|r| Ok(r.conn.query_row("select count(*) from sqlite_master", [], |row| row.get::<_, i64>(0))?))
                .unwrap();
        }
        assert_eq!(store.readers.opened(), 1);
        store.write(|_| store.read(|_| Ok(()))).unwrap();
        assert!(store.readers() >= 1);
    }

    #[test]
    fn a_derived_secret_belongs_to_the_key_and_the_label() {
        let (_a_dir, a) = temp_db("derive-a");
        let (_b_dir, b) = temp_db("derive-b");
        let (first, other) = (Store::open(&a, &[3u8; 32]).unwrap(), Store::open(&b, &[4u8; 32]).unwrap());
        let kit = first.derive_secret("kit");
        drop(first);
        // The same key gives the same secret after a restart; another key or another label does not.
        assert_eq!(Store::open(&a, &[3u8; 32]).unwrap().derive_secret("kit"), kit);
        assert_ne!(other.derive_secret("kit"), kit);
        assert_ne!(other.derive_secret("other"), other.derive_secret("kit"));
        assert_ne!(kit, [3u8; 32]);
    }

    #[test]
    fn a_loop_of_writes_lets_a_waiting_write_in() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        let (_dir, path) = temp_db("writer-in-turn");
        let store = &Store::open_for_test(&path, &[6; 32]).unwrap();
        for _ in 0..20 {
            let written = &AtomicUsize::new(0);
            let (began, first) = std::sync::mpsc::channel();
            let before = std::thread::scope(|s| {
                s.spawn(move || {
                    for n in 0..100 {
                        let write = store.write(|_| {
                            if n == 0 {
                                let came = store.came_next.load(SeqCst);
                                began.send(()).unwrap();
                                // Held until the other write is the next one.
                                while store.came_next.load(SeqCst) == came {
                                    std::thread::yield_now();
                                }
                                // Fails without the queue on one processor too, where the count below can pass.
                                assert!(store.next_writer.try_lock().is_err(), "the one that waits keeps its place");
                            }
                            written.fetch_add(1, SeqCst);
                            Ok(())
                        });
                        write.unwrap();
                    }
                });
                first.recv().unwrap();
                store.write(|_| Ok(written.load(SeqCst))).unwrap()
            });
            assert_eq!(before, 1, "only the write in progress goes before the one that waits");
        }
    }

    #[test]
    fn closing_writes_waits_for_the_write_in_progress_and_refuses_every_later_one() {
        let (_path_dir, path) = temp_db("close-writes");
        let store = std::sync::Arc::new(Store::open(&path, &[3u8; 32]).unwrap());
        store.write(|w| Ok(w.conn().execute("create table t (n integer)", [])?)).unwrap();
        let (entered, release) = (std::sync::mpsc::channel(), std::sync::mpsc::channel::<()>());
        let (s, tx, rx) = (store.clone(), entered.0, release.1);
        let writer = std::thread::spawn(move || {
            s.write(|w| {
                w.conn().execute("insert into t values (1)", [])?;
                tx.send(()).unwrap();
                rx.recv().unwrap();
                Ok(())
            })
        });
        entered.1.recv().unwrap();
        let (s, closed) = (store.clone(), std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let flag = closed.clone();
        let closer = std::thread::spawn(move || {
            s.close_writes();
            flag.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!closed.load(std::sync::atomic::Ordering::SeqCst), "closed while a write was still open");
        release.0.send(()).unwrap();
        writer.join().unwrap().unwrap();
        closer.join().unwrap();
        assert!(store.writes_closed());
        let refused = store.write(|w| Ok(w.conn().execute("insert into t values (2)", [])?)).unwrap_err();
        assert!(refused.to_string().contains(WRITES_CLOSED), "{refused}");
        let n: i64 = store.read(|r| Ok(r.conn().query_row("select count(*) from t", [], |row| row.get(0))?)).unwrap();
        assert_eq!(n, 1, "the write in progress committed, and nothing after it");
    }

    #[test]
    fn a_write_that_panics_releases_the_sqlite_write_lock_at_once() {
        let (_path_dir, path) = temp_db("panic-releases-lock");
        let key = [4u8; 32];
        let store = Store::open(&path, &key).unwrap();
        store.write(|w| Ok(w.conn().execute("create table t (n integer)", [])?)).unwrap();
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            store.write(|w| -> Result<()> {
                w.conn().execute("insert into t values (1)", [])?;
                panic!("in the write")
            })
        }));
        assert!(panicked.is_err());
        // No store write runs in between: a second connection must get the write lock now.
        let other = connect_with_sync(&path, &key, SyncMode::Full).unwrap();
        other.execute_batch("begin immediate; insert into t values (2); commit").unwrap();
        let n: i64 = store.read(|r| Ok(r.conn().query_row("select count(*) from t", [], |row| row.get(0))?)).unwrap();
        assert_eq!(n, 1, "the panicked insert rolled back and the other connection's committed");
    }

    #[test]
    fn a_writer_and_its_nested_read_never_queue_for_a_busy_reader() {
        let (_dir, path) = temp_db("busy-reader");
        let mut store = Store::open(&path, &[3; 32]).unwrap();
        store.readers = readers::Readers::new(1);
        store.write(|w| Ok(w.conn().execute("create table t (n integer)", [])?)).unwrap();
        let count =
            |r: &Read| -> Result<i64> { Ok(r.conn().query_row("select count(*) from t", [], |row| row.get(0))?) };
        // Keep the only reader in a real snapshot until the other thread commits.
        store
            .read(|r| {
                assert_eq!(count(r)?, 0);
                std::thread::scope(|s| {
                    s.spawn(|| {
                        store.write(|w| {
                            w.conn().execute("insert into t values (1)", [])?;
                            assert_eq!(store.read(count)?, 0);
                            Ok(())
                        })
                    })
                    .join()
                    .unwrap()
                })?;
                assert_eq!(count(r)?, 0);
                Ok(())
            })
            .unwrap();
        assert_eq!(store.readers.waits(), 0);
        assert_eq!(store.read(count).unwrap(), 1);
    }

    #[test]
    fn five_warm_readers_close_with_the_encrypted_store() {
        use std::sync::Arc;
        // Each connection keeps one reference until SQLite closes it.
        fn mark(store: &Store, left: usize, live: &Arc<()>) {
            store
                .read(|r| {
                    let marker = live.clone();
                    r.conn().create_scalar_function(
                        "marker",
                        0,
                        rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                        move |_| Ok(Arc::strong_count(&marker) as i64),
                    )?;
                    if left > 1 {
                        mark(store, left - 1, live);
                    }
                    Ok(())
                })
                .unwrap();
        }
        let (_dir, path) = temp_db("warm-readers");
        let key = [3; 32];
        let mut store = Store::open(&path, &key).unwrap();
        store.readers = readers::Readers::new(5);
        let live = Arc::new(());
        mark(&store, 5, &live);
        assert_eq!(Arc::strong_count(&live), 6);
        store.close_writes();
        drop(store);
        assert_eq!(Arc::strong_count(&live), 1);
        assert!(Store::open(&path, &[4; 32]).is_err());
        Store::open(&path, &key).unwrap();
    }

    #[test]
    fn the_file_is_unreadable_without_the_key() {
        let (_path_dir, path) = temp_db("encrypted");
        let key = [7u8; 32];
        let store = Store::open(&path, &key).unwrap();
        store.write(|w| Ok(w.conn().execute("create table secrets (body text)", [])?)).unwrap();
        store.write(|w| Ok(w.conn().execute("insert into secrets values ('the launch is on friday')", [])?)).unwrap();
        drop(store);
        let bytes = std::fs::read(&path).unwrap();
        let wal = std::fs::read(path.with_extension("db-wal")).unwrap_or_default();
        for file in [&bytes, &wal] {
            assert!(!file.windows(6).any(|w| w == b"friday"), "plaintext on disk");
            assert!(!file.windows(7).any(|w| w == b"secrets"), "table name on disk");
        }
        assert!(Store::open(&path, &[8u8; 32]).is_err(), "a wrong key opened it");
        let again = Store::open(&path, &key).unwrap();
        let body: String =
            again.read(|r| Ok(r.conn().query_row("select body from secrets", [], |row| row.get(0))?)).unwrap();
        assert_eq!(body, "the launch is on friday");
    }

    #[test]
    fn a_database_is_open_in_one_process_at_a_time() {
        let (_path_dir, path) = temp_db("lock");
        let key = [3u8; 32];
        let first = Store::open(&path, &key).unwrap();
        let second = Store::open(&path, &key).err().expect("a second open while the first holds it");
        assert!(second.to_string().contains("already open"), "{second}");
        // Taken before the key, as the apps do, it is refused the same way.
        assert!(DbLock::take(&path).is_err());
        drop(first);
        Store::open(&path, &key).unwrap();
    }

    #[test]
    fn an_ordinary_locked_open_refuses_the_replacement_marker() {
        let (_dir, path) = temp_db("uncommitted-replacement");
        let key = [5; 32];
        drop(Store::open(&path, &key).unwrap());
        let before = std::fs::read(&path).unwrap();
        std::fs::write(import_sentinel(&path), b"{}").unwrap();
        let lock = DbLock::take(&path).unwrap();
        let error = Store::open_locked(lock, &path, &key).err().unwrap();
        assert!(error.to_string().contains("was interrupted"), "{error:#}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn upgrading_saved_revisions_does_not_build_the_retired_file_index() {
        for had_index in [false, true] {
            let (_path_dir, path) = temp_db("retired-revision-file-index");
            let key = [7u8; 32];
            let store = Store::open(&path, &key).unwrap();
            store
                .write(|w| {
                    w.conn().execute_batch(
                        "insert into docRevisions (id, created, doc) values (
                        'revision', 1, '{\"workspaceId\":\"workspace\",\"docId\":\"doc\",\"markdown\":\"Saved text\"}'
                     );
                     delete from migrations where name in (
                        'docs/003-revision-files', 'docs/004-retire-revision-file-text-index'
                     );",
                    )?;
                    if had_index {
                        w.conn().execute_batch(
                            "insert into migrations (name, at) values ('docs/003-revision-files', 1);
                         create table docRevisionFiles (revisionId text);
                         create trigger docRevisionFiles_insert after insert on docRevisions begin select 1; end;
                         create trigger docRevisionFiles_update after update on docRevisions begin select 1; end;",
                        )?;
                    }
                    Ok(())
                })
                .unwrap();
            drop(store);

            let conn = connect(&path, &key).unwrap();
            conn.create_scalar_function(
                "krnl_revision_file_ids",
                1,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                |_| -> rusqlite::Result<String> {
                    panic!("historical revisions were scanned while opening the store");
                },
            )
            .unwrap();
            migrate(&conn).unwrap();
            let markdown: String =
                conn.query_row("select doc ->> '$.markdown' from docRevisions", [], |r| r.get(0)).unwrap();
            assert_eq!(markdown, "Saved text");
            let indexes: i64 = conn
                .query_row("select count(*) from sqlite_master where name like 'docRevisionFiles%'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(indexes, 0);
        }
    }

    /// The names of the migrations a database has run.
    /// Every migration's name, in the order `ran` lists them.
    fn every_migration() -> Vec<String> {
        let mut all: Vec<String> =
            schema::migrations().chain([&search::words::MIGRATION]).map(|m| m.name.to_owned()).collect();
        all.sort();
        all
    }

    fn ran(store: &Store) -> Vec<String> {
        store
            .read(|r| {
                let mut q = r.conn().prepare("select name from migrations order by name")?;
                let names = q.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
                Ok(names)
            })
            .unwrap()
    }

    fn user_version(store: &Store) -> i64 {
        store.read(|r| Ok(r.conn().query_row("pragma user_version", [], |row| row.get(0))?)).unwrap()
    }

    /// A database the slice's runner made, which counted migrations in `user_version`, records what
    /// it ran by name and gains the rest over the rows it holds.
    #[test]
    fn a_database_from_before_names_gains_the_rest() {
        let (_path_dir, path) = temp_db("migrate");
        let key = [5u8; 32];
        {
            let conn = connect(&path, &key).unwrap();
            for (i, m) in schema::counted()[..2].iter().enumerate() {
                conn.execute_batch(&format!("begin; {}; pragma user_version = {}; commit;", m.sql, i + 1)).unwrap();
            }
            for (id, rank) in [("b", 2048), ("a", 1024)] {
                conn.execute("insert into issues (id, created, doc) values (?1, 1, json_object('projectId', 'p', 'status', 'todo', 'rank', ?2))", rusqlite::params![id, rank]).unwrap();
            }
        }
        let store = Store::open(&path, &key).unwrap();
        // Its search words move once it is served.
        while store.move_search_on().unwrap() {}
        assert_eq!(ran(&store), every_migration());
        assert_eq!(user_version(&store), NAMED);
        let range = Index::get(krnl_core::Table::Issues, "by_projectId_and_status_and_rank")
            .unwrap()
            .eq("projectId", "p")
            .eq("status", "todo");
        let anyone = krnl_core::Viewer { user_id: "u".into(), memberships: Default::default() };
        let ids: Vec<String> = store
            .read(|r| {
                Ok(r.walk(&range, Order::Asc, None)?
                    .visible_page(&anyone, &|_: &krnl_core::Viewer, _: &Doc| true, 10)
                    .0
                    .into_iter()
                    .map(|d| d.get()["_id"].as_str().unwrap().to_owned())
                    .collect())
            })
            .unwrap();
        assert_eq!(ids, vec!["a", "b"]);
    }

    #[test]
    fn a_new_database_runs_every_migration_once() {
        let (_path_dir, path) = temp_db("fresh");
        let key = [6u8; 32];
        let store = Store::open(&path, &key).unwrap();
        assert_eq!(ran(&store), every_migration());
        assert_eq!(user_version(&store), NAMED);
        let first: Vec<f64> = store
            .read(|r| {
                Ok(r.conn()
                    .prepare("select at from migrations order by name")?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .unwrap();
        drop(store);
        let again = Store::open(&path, &key).unwrap();
        let second: Vec<f64> = again
            .read(|r| {
                Ok(r.conn()
                    .prepare("select at from migrations order by name")?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .unwrap();
        assert_eq!(first, second, "a migration ran twice");
    }

    #[test]
    fn a_failed_fresh_migration_rolls_back_the_entire_schema() {
        let key = [6; 32];
        let fails_at = |name: &str| {
            format!(
                "create trigger fail_migration before insert on migrations when new.name = '{name}'
                 begin select raise(abort, 'test migration failure'); end;"
            )
        };
        let first = schema::migrations().next().unwrap().name;
        let latest = schema::migrations().last().unwrap().name;
        for (obstacle, says) in [
            // The last one, which is newer than schema/fresh.sql, after everything else is made.
            (fails_at(latest), format!("migration {latest}")),
            // One the file covers, after its whole schema is made.
            (fails_at(first), format!("schema/fresh.sql: migration {first}")),
            // Inside the file: a name one of its last statements needs is taken.
            (
                "create trigger page_heads_delete after insert on migrations begin select 1; end;".to_owned(),
                "schema/fresh.sql".to_owned(),
            ),
        ] {
            let (_dir, path) = temp_db("fresh-migration-rollback");
            let conn = connect(&path, &key).unwrap();
            conn.execute_batch(&format!(
                "create table migrations (name text primary key, at real not null) without rowid; {obstacle}"
            ))
            .unwrap();
            drop(conn);

            let error = Store::open(&path, &key).err().unwrap();
            assert_eq!(error.to_string(), says);
            let conn = connect(&path, &key).unwrap();
            let count = |sql| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
            assert_eq!(count("pragma user_version"), 0);
            assert_eq!(count("select count(*) from migrations"), 0);
            // Only the table of migrations and the obstacle are there.
            assert_eq!(count("select count(*) from sqlite_schema where tbl_name <> 'migrations'"), 0);
            assert_eq!(count("select count(*) from sqlite_schema where type = 'table'"), 1);
            let obstacle: String =
                conn.query_row("select name from sqlite_schema where type = 'trigger'", [], |r| r.get(0)).unwrap();
            conn.execute_batch(&format!("drop trigger {obstacle}")).unwrap();
            drop(conn);

            let store = Store::open(&path, &key).unwrap();
            assert_eq!(ran(&store), every_migration());
            assert_eq!(user_version(&store), NAMED);
        }
    }

    #[test]
    fn a_profile_from_either_sync_branch_can_install_the_other_branchs_migration() {
        for first in [&SYNC_PROJECTION_MIGRATION, &docs::OUTBOX_PLAN_MIGRATION] {
            let (_path_dir, path) = temp_db("sync-merge-migrations");
            let key = [6; 32];
            let store = Store::open(&path, &key).unwrap();
            store
                .write(|w| {
                    w.install_v2_migration(&SYNC_CAPTURE_MIGRATION)?;
                    w.install_v2_migration(first)
                })
                .unwrap();
            drop(store);

            let store = Store::open(&path, &key).unwrap();
            store
                .write(|w| {
                    assert!(w.has_v2_migration(first)?);
                    for migration in [&SYNC_PROJECTION_MIGRATION, &docs::OUTBOX_PLAN_MIGRATION] {
                        w.install_v2_migration(migration)?;
                    }
                    w.conn().prepare("select shared_value from sync_projection_fields_v2")?;
                    w.conn().prepare("select plan from sync_outbox_plan_v2")?;
                    Ok(())
                })
                .unwrap();
        }
    }

    #[test]
    fn a_database_from_a_newer_build_is_refused() {
        let key = [9u8; 32];
        let (_unknown_dir, unknown) = temp_db("newer-name");
        Store::open(&unknown, &key)
            .unwrap()
            .write(|w| {
                Ok(w.conn().execute("insert into migrations (name, at) values ('later/001-something', 0)", [])?)
            })
            .unwrap();
        let e = Store::open(&unknown, &key).err().expect("opened a database with a migration it does not know");
        assert!(e.to_string().contains("it has run later/001-something, which this build does not know"), "{e}");

        let (_counted_dir, counted) = temp_db("newer-count");
        connect(&counted, &key).unwrap().execute_batch("pragma user_version = 4").unwrap();
        let e = Store::open(&counted, &key).err().expect("opened a database counted past the slice");
        assert!(e.to_string().contains("newer KRNL OS (schema 4)"), "{e}");
    }

    #[test]
    fn a_failed_write_leaves_nothing() {
        let (_store_dir, store_path) = temp_db("rollback");
        let store = Store::open(&store_path, &[1u8; 32]).unwrap();
        store.write(|w| Ok(w.conn().execute("create table t (x)", [])?)).unwrap();
        let r: Result<()> = store.write(|w| {
            w.conn().execute("insert into t values (1)", [])?;
            bail!("no")
        });
        assert!(r.is_err());
        let n: i64 = store.read(|r| Ok(r.conn().query_row("select count(*) from t", [], |row| row.get(0))?)).unwrap();
        assert_eq!(n, 0);
    }

    // The insert succeeds. Only the commit checks the missing parent.
    fn missing_parent(w: &Write) -> Result<()> {
        w.conn().execute_batch(
            "create table parent (id integer primary key);
             create table child (id references parent(id) deferrable initially deferred);
             insert into child values (1)",
        )?;
        Ok(())
    }

    fn on_rollback(store: &Store, check: impl Fn() -> rusqlite::hooks::Authorization + Send + 'static) {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization, TransactionOperation};

        store
            .writer
            .lock()
            .unwrap()
            .authorizer(Some(move |ctx: AuthContext<'_>| match ctx.action {
                AuthAction::Transaction { operation: TransactionOperation::Rollback } => check(),
                _ => Authorization::Allow,
            }))
            .unwrap();
    }

    #[test]
    fn a_failed_rollback_is_logged_without_replacing_the_commit_error() {
        use std::io::{Read as _, Seek};

        let (_dir, path) = temp_db("rollback-error");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        on_rollback(&store, || rusqlite::hooks::Authorization::Deny);
        let log = std::sync::Arc::new(tempfile::tempfile().unwrap());
        let subscriber = tracing_subscriber::fmt().without_time().with_ansi(false).with_writer(log.clone()).finish();
        let error = tracing::subscriber::with_default(subscriber, || store.write(missing_parent)).unwrap_err();
        assert!(error.to_string().contains("FOREIGN KEY constraint failed"), "{error}");
        let mut output = String::new();
        let mut file = log.as_ref();
        file.rewind().unwrap();
        file.read_to_string(&mut output).unwrap();
        assert!(output.contains("ERROR") && output.contains("roll back"), "{output}");
    }

    #[test]
    fn a_callback_that_rolled_back_is_not_rolled_back_again() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let (_dir, path) = temp_db("manual-rollback");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        on_rollback(&store, move || {
            count.fetch_add(1, Ordering::Relaxed);
            rusqlite::hooks::Authorization::Allow
        });
        let result: Result<()> = store.write(|w| {
            w.conn().execute_batch("rollback")?;
            bail!("original error")
        });
        assert_eq!(result.unwrap_err().to_string(), "original error");
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_failed_commit_releases_the_writer_before_the_next_write() {
        let (_dir, path) = temp_db("failed-commit");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let other = connect(&path, &[1; 32]).unwrap();
        other.busy_timeout(std::time::Duration::ZERO).unwrap();
        let undone = std::rc::Rc::new(std::cell::Cell::new(0));
        let error = store
            .write(|w| {
                let calls = undone.clone();
                w.on_rollback(move || calls.set(calls.get() + 1));
                missing_parent(w)
            })
            .unwrap_err();
        assert!(error.to_string().contains("FOREIGN KEY constraint failed"), "{error}");
        assert_eq!(undone.get(), 1);
        other.execute_batch("begin immediate; rollback").unwrap();
        store.write(|_| Ok(())).unwrap();
    }

    #[test]
    fn commit_callbacks_skip_rolled_back_writes_and_savepoints() {
        let (_dir, path) = temp_db("on-commit");
        let store = Store::open_for_test(&path, &[1u8; 32]).unwrap();
        let committed = std::rc::Rc::new(std::cell::Cell::new(false));
        store
            .write(|w| {
                let flag = committed.clone();
                w.on_commit(move || flag.set(true));
                let failed: Result<()> = w.sync_atomic(|| {
                    w.on_commit(|| panic!("rolled back savepoint"));
                    bail!("no")
                });
                assert!(failed.is_err());
                assert!(!committed.get());
                Ok(())
            })
            .unwrap();
        assert!(committed.get());
        let failed: Result<()> = store.write(|w| {
            w.on_commit(|| panic!("rolled back transaction"));
            bail!("no")
        });
        assert!(failed.is_err());
    }

    #[test]
    fn what_a_write_asks_to_undo_runs_only_when_it_does_not_commit_last_first() {
        let (_store_dir, store_path) = temp_db("on-rollback");
        let store = Store::open_for_test(&store_path, &[1u8; 32]).unwrap();
        let undone = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let note = |what: &'static str| {
            let undone = std::sync::Arc::clone(&undone);
            move || undone.lock().unwrap().push(what)
        };
        store
            .write(|w| {
                w.on_rollback(note("committed"));
                Ok(())
            })
            .unwrap();
        assert!(undone.lock().unwrap().is_empty());
        let failed: Result<()> = store.write(|w| {
            w.on_rollback(note("first"));
            w.on_rollback(note("second"));
            bail!("no")
        });
        assert!(failed.is_err());
        assert_eq!(*undone.lock().unwrap(), ["second", "first"]);
        // A panic inside the write undoes too, and the next write still runs.
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            store.write(|w| -> Result<()> {
                w.on_rollback(note("panicked"));
                panic!("in the write")
            })
        }));
        assert!(panicked.is_err());
        assert_eq!(undone.lock().unwrap().last(), Some(&"panicked"));
        // An undo that panics does not stop the ones asked for before it.
        let failed: Result<()> = store.write(|w| {
            w.on_rollback(note("before a panic"));
            w.on_rollback(|| panic!("in an undo"));
            bail!("no")
        });
        assert!(failed.is_err());
        assert_eq!(undone.lock().unwrap().last(), Some(&"before a panic"));
        store.write(|_| Ok(())).unwrap();
    }
}
