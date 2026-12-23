//! The change log: every field this device set, with the hybrid logical clock reading it was set
//! at. Sync sends a device's new changes to the others (sealed with the scope's key, so the relay
//! cannot read them), and each device applies what it receives: for each field, the change with the
//! newest clock wins, wherever and in whatever order the changes arrive. Two devices that have seen
//! the same changes hold the same rows.
//!
//! A deleted row leaves a tombstone, a change to its `_deleted` field. Remove wins: wherever the
//! tombstone falls among the row's changes, the row is gone, and a change that arrives after it never
//! brings the row back.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Change, Field, Operation, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind};
use krnl_core::{Hlc, Table};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::docs::{local_write_table, refuse_nul, row_to_doc, strip_nul, Doc};
use crate::{track, Read, Store, Write};

mod legacy_history;
pub use legacy_history::PrunedOpsBatch;
pub(crate) use legacy_history::{
    backfill_legacy_history, check_prune_eligibility, compact_clock, confirm_hosted_journal, enable_hosted_compaction,
    ensure_complete_legacy_history, has_peer_attachment, has_sibling_peer, has_sync_enrollment, latest_legacy_clock,
    legacy_history_incomplete, note_local_journal_open, remember_clock,
};

/// The field a tombstone sets. Rows cannot have a field starting with `_`, so no change collides with it.
pub const TOMBSTONE: &str = "_deleted";

/// Whether `field` of `table` holds an object of separate cells, each merged on its own: a change
/// to one key never carries the others with it. A database row's `values` holds one cell per
/// property, and the app writes the whole object back whenever one cell changes, by hand or in a
/// relation or computed refresh (krnl-api database_relations.rs, database_computed.rs). Merged as
/// one field, a refresh on one device would bring back a cell another device edited (KOB-433).
pub fn merged_per_key(table: Table, field: &str) -> bool {
    table == Table::DatabaseRows && field == "values"
}

/// The change log's name for one key of a field merged per key: the field, a dot, then the key.
pub fn key_field(field: &str, key: &str) -> String {
    format!("{field}.{key}")
}

/// The field merged per key that a change of `field` (the whole field, or one key's) belongs to.
fn per_key_field(table: Table, field: &str) -> Option<&str> {
    let whole = field.split_once('.').map_or(field, |(f, _)| f);
    merged_per_key(table, whole).then_some(whole)
}

fn drop_nul_keys(value: &mut Value) -> bool {
    match value {
        Value::Array(items) => items.iter_mut().fold(false, |dropped, item| drop_nul_keys(item) | dropped),
        Value::Object(fields) => {
            let mut dropped = false;
            fields.retain(|key, value| {
                if key.contains('\0') {
                    dropped = true;
                    false
                } else {
                    dropped |= drop_nul_keys(value);
                    true
                }
            });
            dropped
        }
        _ => false,
    }
}

fn warn_dropped_key(table: Table, id: &str, field: &str) {
    tracing::warn!(table = table.name(), row_id = id, field = ?field, "Dropped a legacy key containing U+0000");
}

fn clean_op_value(table: Table, id: &str, field: &str, value: &mut Option<Value>) {
    if let Some(value) = value {
        if drop_nul_keys(value) {
            warn_dropped_key(table, id, field);
        }
        strip_nul(value);
    }
}

/// Restore fields affected by legacy keys from the original history. Exclude a change from
/// merges when its field name is invalid, while keeping the original op available for sync.
pub(crate) fn ignore_legacy_nul_keys(conn: &Connection) -> Result<()> {
    let started = Instant::now();
    let mut affected: BTreeMap<(u32, String), BTreeSet<String>> = BTreeMap::new();
    let mut unreadable = BTreeSet::new();
    // The field is plain SQLite text. The value is JSON text and escapes U+0000.
    let mut candidates = conn.prepare(
        "select hlc, tbl, id, field, value from ops
          where (instr(field, char(0)) > 0 or instr(value, ?1) > 0 or instr(value, char(0)) > 0)
            and field <> ?2",
    )?;
    let mut candidates = candidates.query([r"\u0000", TOMBSTONE])?;
    let mut ignore = conn.prepare("insert into ignored_nul_ops (hlc) values (?1)")?;
    let mut candidate_ops = 0;
    let mut excluded_ops = 0;
    while let Some(row) = candidates.next()? {
        candidate_ops += 1;
        let number = row.get(1)?;
        let Some(table) = Table::from_number(number) else { continue };
        let id: String = row.get(2)?;
        let field: String = row.get(3)?;
        let invalid_field = field.contains('\0');
        let invalid_keys = if invalid_field {
            false
        } else {
            let value = row.get::<_, Option<String>>(4).ok().and_then(|value| parse_op_value(value.as_deref()).ok());
            let Some(value) = value else {
                tracing::warn!(table = table.name(), row_id = id, field = ?field, "Could not read legacy change JSON");
                unreadable.insert((number, id));
                continue;
            };
            value.as_ref().is_some_and(|v| refuse_nul(v, false).is_err())
        };
        if invalid_field || invalid_keys {
            warn_dropped_key(table, &id, &field);
            if invalid_field {
                excluded_ops += ignore.execute([row.get::<_, String>(0)?])?;
            }
            let field = per_key_field(table, &field).map(str::to_owned).unwrap_or(field);
            affected.entry((number, id)).or_default().insert(field);
        }
    }
    let affected_rows = affected.len();
    let mut updated_rows = 0;
    let mut deleted_rows = 0;
    let mut skipped_rows = unreadable.len();
    for (key, fields) in affected {
        if unreadable.contains(&key) {
            continue;
        }
        let (number, id) = key;
        let table = Table::from_number(number).expect("affected table was checked");
        match restore_fields(conn, table, &id, fields) {
            Ok((updated, deleted)) => {
                updated_rows += updated;
                deleted_rows += deleted;
            }
            Err(error) if !conn.is_autocommit() => {
                skipped_rows += 1;
                let sqlite_code = error.downcast_ref::<rusqlite::Error>().and_then(rusqlite::Error::sqlite_error_code);
                tracing::warn!(table = table.name(), row_id = id, ?sqlite_code, "Could not restore legacy row");
            }
            Err(error) => return Err(error),
        }
    }
    tracing::info!(
        migration = crate::schema::normalize_text::SKIP_KEYS,
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
        candidate_ops,
        excluded_ops,
        affected_rows,
        updated_rows,
        deleted_rows,
        skipped_rows,
        "Restored fields affected by legacy keys"
    );
    Ok(())
}

fn parse_op_value(encoded: Option<&str>) -> serde_json::Result<Option<Value>> {
    encoded.map(serde_json::from_str).transpose()
}

/// A row is only written once all of its affected fields can be restored. The counts are updates
/// and deletes, respectively.
fn restore_fields(conn: &Connection, table: Table, id: &str, fields: BTreeSet<String>) -> Result<(usize, usize)> {
    let name = table.name();
    let existing: Option<(f64, String)> = conn
        .query_row(&format!("select created, doc from {name} where id = ?1"), [id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let Some((mut created, body)) = existing else { return Ok((0, 0)) };
    // An edit can arrive before its row's creation. If the rejected edit was all we saw,
    // replay would not have materialized a placeholder row.
    if created == 0.0
        && !conn.query_row("select exists(select 1 from merge_ops where id = ?1)", [id], |r| r.get::<_, bool>(0))?
    {
        let deleted = conn.execute(&format!("delete from {name} where id = ?1"), [id])?;
        return Ok((0, deleted));
    }
    let mut doc: Doc = serde_json::from_str(&body)?;
    for field in fields {
        let value = if merged_per_key(table, &field) {
            settled_per_key(conn, id, &field)?
        } else {
            let encoded: Option<String> = conn
                .prepare_cached("select value from merge_ops where id = ?1 and field = ?2 order by hlc desc limit 1")?
                .query_row([id, &field], |r| r.get(0))
                .optional()?
                .flatten();
            parse_op_value(encoded.as_deref())?
        };
        if field == "_creationTime" {
            created = value.and_then(|v| v.as_f64()).unwrap_or(0.0);
            continue;
        }
        match value {
            Some(mut v) => {
                drop_nul_keys(&mut v);
                strip_nul(&mut v);
                doc.insert(field, v);
            }
            None => {
                doc.remove(&field);
            }
        }
    }
    let updated = conn.execute(
        &format!("update {name} set doc = ?2, created = ?3 where id = ?1"),
        params![id, serde_json::to_string(&doc)?, created],
    )?;
    Ok((updated, 0))
}

/// One field set (or removed, when `value` is None) on one row. Written as JSON, a removal leaves
/// `value` out and a null is written as null, so a cell set to null stays a null on every device
/// and never reads back as a removal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Op {
    pub hlc: String,
    pub table: u32,
    pub id: String,
    pub field: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub value: Option<Value>,
}

/// A `value` that is there, null included, is a value.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

/// An accepted contribution, including candidates for a quarantined row. The sequence is a local
/// journal locator. A transport can attach further provenance to it independently of deduplication.
#[derive(Debug)]
pub struct AcceptedV2Operation {
    pub sequence: i64,
    pub identity: Vec<u8>,
    pub transaction: TransactionId,
    pub origin: RowOrigin,
    pub operation: Operation,
}

#[derive(Debug, PartialEq, Eq)]
pub enum V2Apply {
    Applied {
        recorded: usize,
        changed: bool,
    },
    /// The validated operations are retained. They have no effect until their creation arrives.
    DeferredCreation,
    NeedsBaseline,
    Quarantined {
        recorded: usize,
        changed: bool,
    },
}

impl Read<'_> {
    /// Admitted history ordered by local sequence, including operations waiting for a creation.
    /// The caller can use transport receipts to filter it before replaying.
    pub fn accepted_operations_v2(&self, row: &TypedRowId) -> Result<Vec<AcceptedV2Operation>> {
        self.require_complete_journal()?;
        let mut stmt = self.conn().prepare_cached(
            "select seq, op_id, transaction_id from sync_journal_v2 where tbl = ?1 and id = ?2 order by seq",
        )?;
        let mut rows = stmt.query((row.table().number(), row.id()))?;
        let mut history = Vec::new();
        while let Some(stored) = rows.next()? {
            let identity: Vec<u8> = stored.get(1)?;
            let (origin, indexed_row, operation) = Operation::from_id(&identity)?;
            ensure!(indexed_row == *row, "sync journal identity does not match its index");
            history.push(AcceptedV2Operation {
                sequence: stored.get(0)?,
                identity,
                transaction: TransactionId(stored.get(2)?),
                origin,
                operation,
            });
        }
        Ok(history)
    }

    /// Admitted history for one top-level column (plus creation/deletion markers only), filtered in
    /// SQLite so large sibling column payloads (such as 1 MiB `uiPages.spec` entries) are never
    /// loaded or decoded into Rust.
    fn column_operations_v2(&self, row: &TypedRowId, field: &str) -> Result<Vec<AcceptedV2Operation>> {
        let sql = if self.has_v2_migration(&crate::SYNC_CAPTURE_MIGRATION)? {
            "select j.seq, j.op_id, j.transaction_id from sync_journal_v2 j \
             where j.tbl = ?1 and j.id = ?2 \
               and (json_extract(cast(j.op_id as text), '$[6].set.field.column') in (?3, '_creationTime') \
                 or json_extract(cast(j.op_id as text), '$[6]') = 'delete') \
               and (exists (select 1 from sync_retained_ops_v2 r where r.op_id = j.op_id) \
                 or exists (select 1 from sync_batch_ops_v2 b where b.op_id = j.op_id \
                    and not exists (select 1 from sync_excluded_batches_v2 x where x.batch_hash = b.batch_hash))) \
             order by j.seq"
        } else {
            "select j.seq, j.op_id, j.transaction_id from sync_journal_v2 j \
             where j.tbl = ?1 and j.id = ?2 \
               and (json_extract(cast(j.op_id as text), '$[6].set.field.column') in (?3, '_creationTime') \
                 or json_extract(cast(j.op_id as text), '$[6]') = 'delete') \
             order by j.seq"
        };
        let mut stmt = self.conn().prepare_cached(sql)?;
        let mut rows = stmt.query(params![row.table().number(), row.id(), field])?;
        let mut history = Vec::new();
        while let Some(stored) = rows.next()? {
            let identity: Vec<u8> = stored.get(1)?;
            let (origin, indexed_row, operation) = Operation::from_id(&identity)?;
            ensure!(indexed_row == *row, "sync journal identity does not match its index");
            history.push(AcceptedV2Operation {
                sequence: stored.get(0)?,
                identity,
                transaction: TransactionId(stored.get(2)?),
                origin,
                operation,
            });
        }
        Ok(history)
    }

    /// Creation-time state of a top-level column when true creation history exists locally:
    /// - `Some(Some(v))`: true creation history exists and set `field` to `v` at creation;
    /// - `Some(None)`: true creation history exists and proves `field` was ABSENT at creation
    ///   (ignoring any later edit that added the field);
    /// - `None`: no true creation history exists locally (e.g., only a v2 `Baseline` snapshot or
    ///   history-less row).
    pub fn created_initial_field(&self, table: Table, id: &str, field: &str) -> Result<Option<Option<Value>>> {
        if let Ok(typed) = TypedRowId::new(table, id.to_owned()) {
            let history = self.column_operations_v2(&typed, field)?;
            if let V2Creation::Established {
                origin: origin @ RowOrigin::Created { transaction: creation_tx, .. },
                created: Some(_),
            } = v2_creation(&history)
            {
                let value = history
                    .iter()
                    .filter(|entry| {
                        entry.origin == *origin
                            && entry.transaction == *creation_tx
                            && entry.operation.kind == WriteKind::User
                    })
                    .filter_map(|entry| match &entry.operation.change {
                        Change::Set { field: Field::Column(k), value } if k == field => Some((v2_rank(entry), value)),
                        _ => None,
                    })
                    .min_by(|(a, _), (b, _)| a.cmp(b))
                    .map(|(_, value)| value.clone());
                return Ok(Some(value));
            }
        }
        // `log_new_row` writes `_creationTime` first and then `body` (`BTreeMap`) keys in strict
        // ascending lexicographical order. For every field `<= "workspaceId"`, any value present at
        // creation lies in `[min(hlc of '_creationTime'), min(hlc of 'workspaceId')]`, whereas any
        // later patch has a strictly greater HLC.
        if field <= "workspaceId" {
            let create_hlc: Option<String> = self
                .conn()
                .prepare_cached("select min(hlc) from template_field_history where tbl = ?1 and id = ?2 and field = '_creationTime'")?
                .query_row(params![table.number(), id], |r| r.get(0))
                .optional()?
                .flatten();
            if let Some(create_hlc) = create_hlc {
                let end_hlc: Option<String> = self
                    .conn()
                    .prepare_cached(
                        "select min(hlc) from template_field_history where tbl = ?1 and id = ?2 and field = 'workspaceId' and hlc >= ?3",
                    )?
                    .query_row(params![table.number(), id, &create_hlc], |r| r.get(0))
                    .optional()?
                    .flatten();
                if let Some(end_hlc) = end_hlc {
                    let encoded: Option<String> = self
                        .conn()
                        .prepare_cached(
                            "select o.value from template_field_history o \
                             where o.tbl = ?1 and o.id = ?2 and o.field = ?3 and o.value is not null \
                               and o.hlc >= ?4 and o.hlc <= ?5 \
                             order by o.hlc asc limit 1",
                        )?
                        .query_row(params![table.number(), id, field, &create_hlc, &end_hlc], |r| r.get(0))
                        .optional()?
                        .flatten();
                    return Ok(Some(parse_op_value(encoded.as_deref())?));
                }
            }
        }
        Ok(None)
    }

    /// Initial state of a top-level column from true creation history (preferred) or a live v2
    /// `Baseline` snapshot (ignoring post-creation / post-baseline user edits):
    /// - `Some(Some(v))`: initial/baseline history exists and set `field` to `v`;
    /// - `Some(None)`: initial/baseline history exists and proves `field` was ABSENT initially;
    /// - `None`: no creation or live baseline history exists locally.
    pub fn initial_field(&self, table: Table, id: &str, field: &str) -> Result<Option<Option<Value>>> {
        if let Some(v) = self.created_initial_field(table, id, field)? {
            return Ok(Some(v));
        }
        if let Ok(typed) = TypedRowId::new(table, id.to_owned()) {
            let history = self.column_operations_v2(&typed, field)?;
            if let V2Creation::Established { origin, created: Some(_) } = v2_creation(&history) {
                if !matches!(origin, RowOrigin::Created { .. }) {
                    let value = history
                        .iter()
                        .filter(|entry| entry.origin == *origin && entry.operation.kind == WriteKind::Baseline)
                        .filter_map(|entry| match &entry.operation.change {
                            Change::Set { field: Field::Column(k), value } if k == field => {
                                Some((v2_rank(entry), value))
                            }
                            _ => None,
                        })
                        .min_by(|(a, _), (b, _)| a.cmp(b))
                        .map(|(_, value)| value.clone());
                    return Ok(Some(value));
                }
            }
        }
        Ok(None)
    }

    /// The creation-time value of a top-level column when true creation history exists locally
    /// (native v2 `RowOrigin::Created` creation transaction, or legacy v1 `ops` creation window).
    /// Unlike [`Self::original_field`], returns `None` when only a v2 `Baseline` snapshot is present
    /// (which may have been captured after post-install edits on another replica).
    pub fn created_field(&self, table: Table, id: &str, field: &str) -> Result<Option<Value>> {
        if let Some(initial) = self.created_initial_field(table, id, field)? {
            return Ok(initial);
        }
        if field > "workspaceId" {
            let encoded: Option<String> = self
                .conn()
                .prepare_cached(
                    "select o.value from template_field_history o \
                     where o.tbl = ?1 and o.id = ?2 and o.field = ?3 and o.value is not null \
                       and exists (select 1 from template_field_history c where c.tbl = ?1 and c.id = ?2 and c.field = '_creationTime') \
                     order by o.hlc asc limit 1",
                )?
                .query_row(params![table.number(), id, field], |r| r.get(0))
                .optional()?
                .flatten();
            return Ok(parse_op_value(encoded.as_deref())?);
        }
        Ok(None)
    }

    /// The earliest recorded value of a top-level column in this row's sync journal, or `None` when
    /// no journaled value exists. Precedence:
    /// 1. Native v2 creation (`RowOrigin::Created`) earliest `WriteKind::User` op;
    /// 2. Legacy v1 `ops` earliest op (beats a v2 `Baseline` snapshot captured after a rename);
    /// 3. Fallback to v2 `Baseline` / earliest op for replicas that only received the snapshot.
    pub fn original_field(&self, table: Table, id: &str, field: &str) -> Result<Option<Value>> {
        if let Some(v) = self.created_field(table, id, field)? {
            return Ok(Some(v));
        }
        if let Ok(typed) = TypedRowId::new(table, id.to_owned()) {
            let history = self.column_operations_v2(&typed, field)?;
            if let V2Creation::Established { origin, .. } = v2_creation(&history) {
                let earliest_any = history
                    .iter()
                    .filter(|entry| entry.origin == *origin)
                    .filter_map(|entry| match &entry.operation.change {
                        Change::Set { field: Field::Column(k), value } if k == field => Some((v2_rank(entry), value)),
                        _ => None,
                    })
                    .min_by(|(a, _), (b, _)| a.cmp(b));
                if let Some((_, value)) = earliest_any {
                    return Ok(Some(value.clone()));
                }
            }
        }
        Ok(None)
    }
}

fn validate_v2_op(table: Table, op: &Operation) -> Result<()> {
    ensure!(op.hlc.millis <= 9_999_999_999_999 && op.hlc.counter <= 999_999, "sync clock out of range");
    ensure!(
        op.kind != WriteKind::Baseline || op.hlc == Operation::BASELINE_CLOCK,
        "sync baseline carries a nonbaseline clock"
    );
    let (field, value) = match &op.change {
        Change::Set { field, value } => (field, Some(value)),
        Change::Clear { field } => (field, None),
        Change::Delete => return Ok(()),
    };
    match field {
        Field::ValuesPresent => {
            ensure!(
                table == Table::DatabaseRows && value.is_some_and(Value::is_boolean),
                "invalid sync values presence"
            );
        }
        Field::Cell(key) => {
            ensure!(table == Table::DatabaseRows, "cell outside a database row");
            ensure!(!key.contains('\0'), "U+0000 in a cell key");
        }
        Field::Column(key) => {
            ensure!(!key.contains('\0'), "U+0000 in a field key");
            ensure!(per_key_field(table, key).is_none(), "whole values and legacy cell aliases are not v2 fields");
            if key == "_creationTime" {
                ensure!(
                    value.and_then(Value::as_f64).is_some_and(|created| created.is_finite() && created >= 0.0),
                    "invalid sync creation time"
                );
            } else {
                ensure!(!key.starts_with('_'), "reserved sync field");
            }
        }
    }
    if let Some(value) = value {
        refuse_nul(value, true)?;
    }
    Ok(())
}

fn creation_time(op: &Operation) -> Option<f64> {
    match &op.change {
        Change::Set { field: Field::Column(key), value } if key == "_creationTime" => value.as_f64(),
        _ => None,
    }
}

pub(crate) fn sync_clock_v2(conn: &Connection) -> Result<Option<Hlc>> {
    let encoded: Option<String> =
        conn.query_row("select value from meta where key = 'sync_v2_clock'", [], |r| r.get(0)).optional()?;
    encoded.map(|clock| Hlc::decode(&clock).context("invalid persisted sync clock")).transpose()
}

pub(crate) enum V2Creation<'a> {
    Missing,
    Conflicting,
    Established { origin: &'a RowOrigin, created: Option<f64> },
}

fn is_baseline_tombstone(op: &Operation) -> bool {
    op.kind == WriteKind::Baseline && op.change == Change::Delete
}

pub(crate) fn v2_creation(history: &[AcceptedV2Operation]) -> V2Creation<'_> {
    let mut markers = history.iter().filter_map(|entry| {
        let time = creation_time(&entry.operation);
        (time.is_some() || is_baseline_tombstone(&entry.operation)).then_some((&entry.origin, time))
    });
    let Some((origin, mut created)) = markers.next() else { return V2Creation::Missing };
    for (other_origin, other_time) in markers {
        if other_origin != origin || created.zip(other_time).is_some_and(|(a, b)| a != b) {
            return V2Creation::Conflicting;
        }
        created = created.or(other_time);
    }
    V2Creation::Established { origin, created }
}

pub(crate) enum V2Record {
    Recorded { waiting: bool },
    NeedsBaseline,
}

pub(crate) struct V2Materialized {
    pub changed: bool,
}

impl Write<'_> {
    /// Apply an admitted row mutation. The caller verifies its signed frontier, placement and
    /// origin. Edits without an established creation are durable and invisible.
    pub fn apply_v2(&self, mutation: &RowMutation) -> Result<V2Apply> {
        self.apply_v2_mutation(mutation, false)
    }

    /// Install an admitted baseline from the verified manifest. This is the path that can
    /// attach a v2 journal to a pre-existing legacy row.
    pub fn seed_v2(&self, mutation: &RowMutation) -> Result<V2Apply> {
        ensure!(
            !matches!(mutation.origin, RowOrigin::Created { .. })
                && mutation.operations.iter().all(|op| op.kind == WriteKind::Baseline)
                && mutation.operations.iter().any(|op| creation_time(op).is_some() || is_baseline_tombstone(op)),
            "a seed requires an import or legacy baseline creation marker or tombstone"
        );
        self.apply_v2_mutation(mutation, true)
    }

    fn apply_v2_mutation(&self, mutation: &RowMutation, seed: bool) -> Result<V2Apply> {
        self.require_sync_writer()?;
        self.ensure_baseline_writable_v2()?;
        self.sync_atomic(|| {
            self.install_v2_migration(&crate::SYNC_CAPTURE_MIGRATION)?;
            let row = &mutation.row;
            let before = self.eligible_operations_v2(row)?;
            let state = self.sync_row_state_v2(row)?;
            if matches!(self.record_v2_mutation(mutation, seed)?, V2Record::NeedsBaseline) {
                return Ok(V2Apply::NeedsBaseline);
            }
            self.retain_sync_contribution_v2(mutation, if seed { "baseline" } else { "local" })?;
            let history = self.eligible_operations_v2(row)?;
            let recorded = history.len() - before.len();
            if recorded == 0 {
                return Ok(V2Apply::Applied { recorded, changed: false });
            }
            let mut dirty = BTreeSet::new();
            let changed = self.reconcile_sync_row_v2(row, &mut dirty)?;
            let after = self.sync_row_state_v2(row)?;
            if !changed && after != state {
                dirty.insert(row.clone());
                dirty.extend(self.sync_linked_rows_v2(row)?);
            }
            self.mark_sync_dirty(&dirty)?;
            Ok(match &after {
                crate::sync_rebuild::SyncRowStateV2::Quarantined => V2Apply::Quarantined { recorded, changed },
                _ if !history.iter().any(|entry| {
                    entry.origin == mutation.origin
                        && (creation_time(&entry.operation).is_some() || is_baseline_tombstone(&entry.operation))
                }) =>
                {
                    V2Apply::DeferredCreation
                }
                _ => V2Apply::Applied { recorded, changed },
            })
        })
    }

    pub(crate) fn record_v2_mutation(&self, mutation: &RowMutation, seed: bool) -> Result<V2Record> {
        let row = &mutation.row;
        let table = row.table();
        ensure!(!local_write_table(table), "device-local table cannot have a sync journal");
        ensure!(!mutation.operations.is_empty(), "empty sync mutation");
        for op in &mutation.operations {
            validate_v2_op(table, op)?;
        }
        let creations = mutation.operations.iter().filter(|op| creation_time(op).is_some()).count();
        let baseline_tombstone = mutation.operations.iter().any(is_baseline_tombstone);
        ensure!(creations <= 1, "multiple creation markers in a sync mutation");
        ensure!(
            !baseline_tombstone || seed && !matches!(mutation.origin, RowOrigin::Created { .. }),
            "a baseline tombstone requires a verified manifest"
        );
        let creating = creations == 1 || baseline_tombstone;

        let number = table.number();
        let id = row.id();
        let origin = serde_json::to_string(&mutation.origin)?;
        let (has_creation, known): (bool, bool) = self
            .conn()
            .prepare_cached(
                "select count(*) > 0, coalesce(max(origin = ?3), 0) from sync_origins_v2 where tbl = ?1 and id = ?2",
            )?
            .query_row((number, id, &origin), |r| Ok((r.get(0)?, r.get(1)?)))?;
        if creating && !known {
            if !has_creation && !seed && self.read_untracked(table, id)?.is_some() {
                return Ok(V2Record::NeedsBaseline);
            }
            self.conn()
                .prepare_cached("insert into sync_origins_v2 values (?1, ?2, ?3)")?
                .execute((number, id, &origin))?;
        }

        let mut record = self.conn().prepare_cached(
            "insert into sync_journal_v2 (op_id, tbl, id, transaction_id) values (?1, ?2, ?3, ?4)
             on conflict (op_id) do nothing",
        )?;
        let mut newest = None;
        for op in &mutation.operations {
            let key = op.id(&mutation.origin, row);
            if record.execute((key.as_bytes(), number, id, mutation.transaction.0))? > 0 {
                newest = newest.max(Some(op.hlc));
            }
        }
        if let Some(clock) = newest {
            self.conn()
                .prepare_cached(
                    "insert into meta (key, value) values ('sync_v2_clock', ?1)
                 on conflict (key) do update set value = max(value, excluded.value)",
                )?
                .execute([clock.encode()])?;
            self.store.clock.lock().unwrap().observe(clock);
        }
        Ok(V2Record::Recorded { waiting: !known && !creating })
    }

    /// Reconcile a locally stored row with its eligible v2 sync journal before mutating it.
    /// If a local schema migration (such as `uiPages/002`) wrote unjournaled fields to `doc`
    /// on a row that already has an established v2 sync journal, rematerializing from the journal
    /// ensures the sender's `before` image matches every peer's materialized row.
    pub fn rematerialize_if_journaled_v2(&self, table: Table, id: &str) -> Result<bool> {
        if !self.has_v2_migration(&crate::SYNC_CAPTURE_MIGRATION)? {
            return Ok(false);
        }
        let Ok(typed) = TypedRowId::new(table, id.to_owned()) else { return Ok(false) };
        let history = self.eligible_operations_v2(&typed)?;
        if !matches!(v2_creation(&history), V2Creation::Established { .. }) {
            return Ok(false);
        }
        Ok(self.materialize_v2(&typed, &history)?.changed)
    }

    pub(crate) fn materialize_v2(&self, row: &TypedRowId, history: &[AcceptedV2Operation]) -> Result<V2Materialized> {
        let table = row.table();
        let id = row.id();
        let (origin, created) = match v2_creation(history) {
            V2Creation::Missing | V2Creation::Conflicting => return self.remove_v2_row(table, id),
            V2Creation::Established { origin, created } => (origin, created),
        };
        let mut winners: BTreeMap<&Field, &AcceptedV2Operation> = BTreeMap::new();
        for accepted in history.iter().filter(|entry| entry.origin == *origin) {
            let field = match &accepted.operation.change {
                Change::Set { field: Field::Column(key), .. } if key == "_creationTime" => continue,
                Change::Set { field, .. } | Change::Clear { field } => field,
                Change::Delete => {
                    return self.remove_v2_row(table, id);
                }
            };
            if winners.get(field).is_none_or(|old| v2_rank(old) < v2_rank(accepted)) {
                winners.insert(field, accepted);
            }
        }

        let created = created.context("missing v2 creation time")?;
        let mut doc = Doc::new();
        let mut cells = Doc::new();
        // An older baseline always materialized this object, even if it had no cells.
        let mut values_present = true;
        for (field, accepted) in winners {
            if let Change::Set { value, .. } = &accepted.operation.change {
                let (target, key) = match field {
                    Field::Column(key) => (&mut doc, key),
                    Field::Cell(key) => (&mut cells, key),
                    Field::ValuesPresent => {
                        values_present = value.as_bool().expect("validated values presence");
                        continue;
                    }
                };
                target.insert(key.clone(), value.clone());
            }
        }
        if table == Table::DatabaseRows && (values_present || !cells.is_empty()) {
            doc.insert("values".into(), Value::Object(cells));
        }
        let mut body = Value::Object(doc);
        body.sort_all_objects();
        let body = body.to_string();
        let before: Option<(f64, String)> = self
            .conn()
            .prepare_cached(&format!("select created, doc from {} where id = ?1", table.name()))?
            .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let before = if let Some((old_created, old_body)) = before {
            let old = row_to_doc(id.to_owned(), old_created, &old_body)?;
            let mut shared = self.shared_before_v2(table, id, &old)?;
            shared.remove("_id");
            shared.remove("_creationTime");
            let mut canonical = Value::Object(shared);
            canonical.sort_all_objects();
            if old_created == created && serde_json::to_string(&canonical)? == body {
                return Ok(V2Materialized { changed: false });
            }
            Some(old)
        } else {
            None
        };
        self.conn()
            .prepare_cached(&format!(
                "insert into {} (id, created, doc) values (?1, ?2, ?3)
             on conflict (id) do update set created = excluded.created, doc = excluded.doc",
                table.name()
            ))?
            .execute((id, created, &body))?;
        self.clear_projection_fields_v2(table, id)?;
        let after = row_to_doc(id.to_owned(), created, &body)?;
        track::note_write(self, table, before.as_ref(), Some(&after))?;
        Ok(V2Materialized { changed: true })
    }
    fn remove_v2_row(&self, table: Table, id: &str) -> Result<V2Materialized> {
        self.clear_projection_fields_v2(table, id)?;
        Ok(V2Materialized { changed: self.remove_row(table, id)?.is_some() })
    }
}

fn v2_rank(accepted: &AcceptedV2Operation) -> (WriteKind, Hlc, &[u8]) {
    (accepted.operation.kind, accepted.operation.hlc, &accepted.identity)
}

impl Op {
    /// Whether this change deleted the row.
    pub fn is_tombstone(&self) -> bool {
        self.field == TOMBSTONE
    }
}

impl Read<'_> {
    /// Whether this device has seen a remove-wins deletion for a row.
    pub fn tombstoned(&self, id: &str) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached(
                "select 1 from legacy_row_history where id = ?1 and merged_delete
                  union all select 1 from merge_ops where id = ?1 and field = ?2 limit 1",
            )?
            .query_row([id, TOMBSTONE], |_| Ok(()))
            .optional()?
            .is_some())
    }
}

impl<'c> Write<'c> {
    pub(crate) fn log(&self, hlc: &Hlc, table: Table, id: &str, field: &str, value: Option<&Value>) -> Result<()> {
        // A local table's rows are this device's own (`Table::is_local`): nothing to send.
        if local_write_table(table) {
            return Ok(());
        }
        self.conn
            .prepare_cached("insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, ?4, ?5)")?
            .execute(rusqlite::params![hlc.encode(), table.number(), id, field, value.map(|v| v.to_string())])?;
        Ok(())
    }

    /// Apply changes from another device. Returns how many changed a row here.
    pub fn apply(&self, ops: &[Op]) -> Result<usize> {
        if !ops.is_empty() {
            self.require_sync_writer()?;
            self.ensure_baseline_writable_v2()?;
        }
        let mut changed = 0;
        for op in ops {
            let hlc = Hlc::decode(&op.hlc).context("a change with a bad clock reading")?;
            // The log holds every stamp in one spelling, so look for this one in that spelling:
            // another spelling of a stamp already here is the same change sent twice.
            let stamp = hlc.encode();
            self.store.clock.lock().unwrap().observe(hlc);
            // A change to a local table never comes from another device; one that claims to is dropped.
            let Some(table) = Table::from_number(op.table).filter(|t| !local_write_table(*t)) else { continue };
            if op.field.contains('\0') {
                warn_dropped_key(table, &op.id, &op.field);
                continue;
            }
            // No device logs a change to `_id` or another system name; read back, it would stand in
            // for the row's own (`docs::row_to_doc`). Only the creation time and the tombstone travel.
            if op.field.starts_with('_') && op.field != "_creationTime" && !op.is_tombstone() {
                tracing::warn!(table = table.name(), row_id = %op.id, field = ?op.field, "Dropped a change to a system field");
                continue;
            }
            // Already here (sent twice, or came back by another path).
            let seen: Option<i64> = self
                .conn
                .prepare_cached("select 1 from ops where hlc = ?1")?
                .query_row([&stamp], |r| r.get(0))
                .optional()?;
            if seen.is_some() {
                continue;
            }
            let gone = self.tombstoned(&op.id)?;
            let newest: Option<String> = self
                .conn
                .prepare_cached("select max(hlc) from merge_ops where id = ?1 and field = ?2")?
                .query_row([&op.id, &op.field], |r| r.get(0))?;
            // Kept even when it changes nothing here, so it is not applied twice and sync passes it on.
            self.log(&hlc, table, &op.id, &op.field, op.value.as_ref())?;
            if gone {
                continue;
            }
            if op.is_tombstone() {
                if self.remove_row(table, &op.id)?.is_some() {
                    changed += 1;
                }
                continue;
            }
            if let Some(field) = per_key_field(table, &op.field) {
                if self.settle_per_key(table, &op.id, field)? {
                    changed += 1;
                }
                continue;
            }
            if newest.is_some_and(|n| n > stamp) {
                continue;
            }
            let mut value = op.value.clone();
            clean_op_value(table, &op.id, &op.field, &mut value);
            self.set_field(table, &op.id, &op.field, value)?;
            changed += 1;
        }
        Ok(changed)
    }

    fn settle_per_key(&self, table: Table, id: &str, field: &str) -> Result<bool> {
        let mut value = settled_per_key(self.conn(), id, field)?;
        clean_op_value(table, id, field, &mut value);
        let now = self.read_untracked(table, id)?.and_then(|mut d| d.remove(field));
        if now == value {
            return Ok(false);
        }
        self.set_field(table, id, field, value)?;
        Ok(true)
    }

    /// Materialize a cleaned field. The original change stays in the log for sync.
    fn set_field(&self, table: Table, id: &str, field: &str, value: Option<Value>) -> Result<()> {
        let before = self.read_untracked(table, id)?;
        if field == "_creationTime" {
            let created = value.as_ref().and_then(Value::as_f64).unwrap_or(0.0);
            self.conn
                .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, '{{}}') on conflict (id) do update set created = ?2", table.name()))?
                .execute(rusqlite::params![id, created])?;
        } else {
            let mut body: serde_json::Map<String, Value> = match &before {
                Some(d) => d.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), v.clone())).collect(),
                None => Default::default(),
            };
            match value {
                Some(v) => body.insert(field.to_owned(), v),
                None => body.remove(field),
            };
            self.conn
                .prepare_cached(&format!(
                    "insert into {} (id, created, doc) values (?1, 0, ?2) on conflict (id) do update set doc = ?2",
                    table.name()
                ))?
                .execute(rusqlite::params![id, Value::Object(body).to_string()])?;
        }
        let after = self.read_untracked(table, id)?;
        track::note_write(self, table, before.as_ref(), after.as_ref())
    }
}

/// Set a field merged per key to what its logged changes make it, whatever order they came in.
/// Only a whole change to something that is not an object (a removal, say) clears the keys
/// before it. A whole change to an object sets the keys it holds and no others, so a device
/// that writes a cell before the row's other cells reach it never clears them. After the newest
/// clearing change, each key takes its newest change; with none, the field is what that
/// clearing change made it.
fn settled_per_key(conn: &Connection, id: &str, field: &str) -> Result<Option<Value>> {
    let lo = key_field(field, "");
    // Every key's name sorts between `field.` and `field/`, so the change log's index finds them.
    let hi = format!("{field}/");
    let changes: Vec<(String, String, Option<String>)> = conn
        .prepare_cached(
            "select hlc, field, value from merge_ops where id = ?1 and (field = ?2 or (field >= ?3 and field < ?4))",
        )?
        .query_map(rusqlite::params![id, field, lo, hi], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let changes = changes
        .iter()
        .map(|(hlc, f, v)| Ok((hlc.as_str(), f.as_str(), parse_op_value(v.as_deref())?)))
        .collect::<serde_json::Result<Vec<_>>>()?;
    let clearing = changes
        .iter()
        .filter(|(_, f, v)| *f == field && !matches!(v, Some(Value::Object(_))))
        .max_by_key(|(hlc, _, _)| *hlc);
    let since = clearing.map_or("", |(hlc, _, _)| *hlc);
    // Each key's newest change after the clearing one: a change of the key itself, or a whole
    // change to an object that holds it.
    let mut keys: BTreeMap<&str, (&str, Option<&Value>)> = Default::default();
    let mut object = false;
    for (hlc, f, v) in changes.iter().filter(|(hlc, _, _)| *hlc > since) {
        let mut take = |key, v| {
            if keys.get(key).is_none_or(|(h, _)| h < hlc) {
                keys.insert(key, (*hlc, v));
            }
        };
        if let Some(key) = f.strip_prefix(lo.as_str()) {
            object = true;
            take(key, v.as_ref());
        } else if let Some(Value::Object(cells)) = v {
            object = true;
            for (key, v) in cells {
                take(key.as_str(), Some(v));
            }
        }
    }
    Ok(if object {
        let cells = keys.into_iter().filter_map(|(key, (_, v))| Some((key.to_owned(), v?.clone()))).collect();
        Some(Value::Object(cells))
    } else {
        clearing.and_then(|(_, _, v)| v.clone())
    })
}

impl Store {
    /// This device's changes after `seq` in its log, oldest first, and the last seq returned.
    pub fn ops_since(&self, seq: i64, limit: usize) -> Result<(Vec<Op>, i64)> {
        self.read(|r| {
            r.require_complete_journal()?;
            read_ops_since(r, seq, limit)
        })
    }

    /// Inspect retained rows in a fixture without presenting them as a complete sync log.
    #[cfg(any(test, feature = "testkit"))]
    pub fn retained_ops_for_test(&self, seq: i64, limit: usize) -> Result<(Vec<Op>, i64)> {
        self.read(|r| read_ops_since(r, seq, limit))
    }
}

fn read_ops_since(r: &Read<'_>, seq: i64, limit: usize) -> Result<(Vec<Op>, i64)> {
    let mut stmt = r
        .conn()
        .prepare_cached("select seq, hlc, tbl, id, field, value from ops where seq > ?1 order by seq limit ?2")?;
    let mut last = seq;
    let ops = stmt
        .query_map(rusqlite::params![seq, limit as i64], |row| {
            let value: Option<String> = row.get(5)?;
            Ok((
                row.get::<_, i64>(0)?,
                Op {
                    hlc: row.get(1)?,
                    table: row.get(2)?,
                    id: row.get(3)?,
                    field: row.get(4)?,
                    // A value that does not read is refused, not sent as None: None is "clear this
                    // field", which every other device would then do.
                    value: parse_op_value(value.as_deref()).map_err(|e| {
                        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(e))
                    })?,
                },
            ))
        })?
        .map(|r| {
            r.map(|(s, op)| {
                last = s;
                op
            })
        })
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("a logged change holds a value that does not read as JSON")?;
    Ok((ops, last))
}

#[cfg(test)]
mod tests {
    use crate::{temp_db, Op, Store};
    use krnl_core::Table;
    use serde_json::{json, Value};

    mod v2 {
        use super::*;
        use crate::ops::V2Apply;
        use krnl_core::sync_types::{
            Change, Feature, Field, ImportOrigin, Operation, Place, Placement, RowMutation, RowOrigin, Scope,
            TransactionId, TypedRowId, WriteKind,
        };
        use krnl_core::{new_id, Hlc};

        fn mutation(table: Table, feature: Feature) -> RowMutation {
            let scope = Scope {
                workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature,
                epoch: 1,
            };
            RowMutation {
                transaction: TransactionId([1; 16]),
                row: TypedRowId::new(table, new_id(table)).unwrap(),
                origin: RowOrigin::Created { device: [1; 32], transaction: TransactionId([1; 16]) },
                placement: Placement { before: None, after: Some(scope) },
                operations: vec![user(1, set("title", json!("created"))), user(1, set("_creationTime", json!(1)))],
            }
        }

        fn user(millis: u64, change: Change) -> Operation {
            Operation { hlc: Hlc { millis, counter: 0, device: 9 }, kind: WriteKind::User, change }
        }

        fn baseline(change: Change) -> Operation {
            Operation { hlc: Operation::BASELINE_CLOCK, kind: WriteKind::Baseline, change }
        }

        fn set(key: &str, value: Value) -> Change {
            Change::Set { field: Field::Column(key.into()), value }
        }

        fn cell(key: &str, value: Value) -> Change {
            Change::Set { field: Field::Cell(key.into()), value }
        }

        fn edited(create: &RowMutation, transaction: u8, operations: Vec<Operation>) -> RowMutation {
            let placement = Placement { before: create.placement.after.clone(), after: create.placement.after.clone() };
            RowMutation { transaction: TransactionId([transaction; 16]), placement, operations, ..create.clone() }
        }

        fn read(store: &Store, row: &TypedRowId) -> Option<super::super::Doc> {
            store.read(|r| r.get(row.table(), row.id())).unwrap()
        }

        #[test]
        fn equal_clocks_converge_across_scopes_and_on_one_field_and_replays_deduplicate() {
            let first = mutation(Table::Issues, Feature::Issues);
            let mut second = mutation(Table::Boards, Feature::Boards);
            second.placement.after.as_mut().unwrap().workspace =
                first.placement.after.as_ref().unwrap().workspace.clone();
            let a = edited(&first, 2, vec![user(2, set("title", json!("A")))]);
            let b = edited(&first, 3, vec![user(2, set("title", json!("B")))]);
            let other_scope = edited(&second, 4, vec![user(2, set("title", json!("board")))]);
            for edits in [[&a, &b, &other_scope], [&other_scope, &b, &a]] {
                let (_store_dir, store_path) = temp_db("v2-equal-clocks");
                let store = Store::open_for_test(&store_path, &[5; 32]).unwrap();
                for row in [&first, &second] {
                    assert_eq!(
                        store.write(|w| w.apply_v2(row)).unwrap(),
                        V2Apply::Applied { recorded: 2, changed: true }
                    );
                }
                for edit in edits {
                    assert!(matches!(store.write(|w| w.apply_v2(edit)).unwrap(), V2Apply::Applied { recorded: 1, .. }));
                }
                let mut retry = b.clone();
                retry.transaction = TransactionId([9; 16]);
                let (result, writes) = store.write_tracked(|w| w.apply_v2(&retry)).unwrap();
                assert_eq!(result, V2Apply::Applied { recorded: 0, changed: false });
                assert!(writes.is_empty());
                assert_eq!(read(&store, &first.row).unwrap()["title"], "B");
                assert_eq!(read(&store, &second.row).unwrap()["title"], "board");
                store
                    .read(|r| {
                        assert_eq!(r.accepted_operations_v2(&first.row)?.len(), 4);
                        assert_eq!(r.accepted_operations_v2(&second.row)?.len(), 3);
                        Ok(())
                    })
                    .unwrap();
                assert!(store.ops_since(0, 100).unwrap().0.is_empty());
            }
        }

        #[test]
        fn migrated_database_cells_and_late_baselines_preserve_edits_null_and_clear() {
            let mut create = mutation(Table::DatabaseRows, Feature::Docs);
            create.origin = RowOrigin::Imported(ImportOrigin { archive_sha256: [2; 32], importer_plan: 7 });
            let (_path_dir, path) = temp_db("v2-legacy-values");
            let key = [5; 32];
            let store = Store::open_for_test(&path, &key).unwrap();
            let legacy = [
                ("_creationTime", json!(1)),
                ("values", json!({"a": "old A", "b": "old B", "untouched": 3, "bad\0cell": 4})),
            ];
            let ops: Vec<_> = legacy
                .into_iter()
                .enumerate()
                .map(|(i, (field, value))| Op {
                    hlc: Hlc { millis: 1, counter: i as u32, device: 9 }.encode(),
                    table: Table::DatabaseRows.number(),
                    id: create.row.id().into(),
                    field: field.into(),
                    value: Some(value),
                })
                .collect();
            store.write(|w| w.apply(&ops)).unwrap();
            assert_eq!(
                read(&store, &create.row).unwrap()["values"],
                json!({"a": "old A", "b": "old B", "untouched": 3})
            );

            // Simulates the seed package turning the normalized current state into cell records.
            let doc = read(&store, &create.row).unwrap();
            create.operations = vec![baseline(set("_creationTime", doc["_creationTime"].clone()))];
            create.operations.extend(
                doc["values"].as_object().unwrap().iter().map(|(key, value)| baseline(cell(key, value.clone()))),
            );
            assert_eq!(store.write(|w| w.apply_v2(&create)).unwrap(), V2Apply::NeedsBaseline);
            store.write(|w| w.seed_v2(&create)).unwrap();
            let edit = edited(
                &create,
                2,
                vec![user(2, Change::Clear { field: Field::Cell("a".into()) }), user(2, cell("b", Value::Null))],
            );
            store.write(|w| w.apply_v2(&edit)).unwrap();
            let late = edited(
                &create,
                3,
                vec![
                    baseline(cell("a", json!("restored"))),
                    baseline(cell("b", json!("new baseline"))),
                    baseline(cell("late", json!(4))),
                ],
            );
            store.write(|w| w.apply_v2(&late)).unwrap();
            let wrong = edited(&create, 4, vec![user(3, set("values", json!({"a": "whole object"})))]);
            assert!(store.write(|w| w.apply_v2(&wrong)).is_err());
            assert_eq!(store.ops_since(0, 100).unwrap().0, ops);
            drop(store);
            let store = Store::open_for_test(&path, &key).unwrap();
            assert_eq!(read(&store, &create.row).unwrap()["values"], json!({"b": null, "untouched": 3, "late": 4}));
        }

        #[test]
        fn deletion_waits_for_creation_then_wins_over_all_fields_of_that_origin() {
            let create = mutation(Table::Issues, Feature::Issues);
            let gone = edited(&create, 2, vec![user(2, Change::Delete)]);
            let edit = edited(&create, 3, vec![user(3, set("title", json!("later")))]);
            for after_create in [[&gone, &edit], [&edit, &gone]] {
                let (_store_dir, store_path) = temp_db("v2-tombstone");
                let store = Store::open_for_test(&store_path, &[5; 32]).unwrap();
                assert_eq!(store.write(|w| w.apply_v2(&gone)).unwrap(), V2Apply::DeferredCreation);
                store.write(|w| w.apply_v2(&create)).unwrap();
                for mutation in after_create {
                    store.write(|w| w.apply_v2(mutation)).unwrap();
                }
                assert!(read(&store, &create.row).is_none());
                assert_eq!(store.read(|r| Ok(r.accepted_operations_v2(&create.row)?.len())).unwrap(), 4);
            }
        }

        #[test]
        fn incompatible_creations_are_quarantined_in_both_orders_and_survive_restart() {
            let native = mutation(Table::Issues, Feature::Issues);
            let mut imported = native.clone();
            imported.origin = RowOrigin::Imported(ImportOrigin { archive_sha256: [3; 32], importer_plan: 1 });
            imported.operations =
                vec![baseline(set("title", json!("imported"))), baseline(set("_creationTime", json!(2)))];
            for (first, other) in [(&native, &imported), (&imported, &native)] {
                let (_path_dir, path) = temp_db("v2-origin-collision");
                let key = [5; 32];
                let store = Store::open(&path, &key).unwrap();
                store.write(|w| w.apply_v2(first)).unwrap();
                let visible = read(&store, &first.row).unwrap();
                for change in [set("title", json!("wrong origin")), Change::Delete] {
                    let wrong = edited(other, 4, vec![user(3, change)]);
                    assert_eq!(store.write(|w| w.apply_v2(&wrong)).unwrap(), V2Apply::DeferredCreation);
                    assert_eq!(read(&store, &first.row).as_ref(), Some(&visible));
                }
                assert_eq!(
                    store.write(|w| w.apply_v2(other)).unwrap(),
                    V2Apply::Quarantined { recorded: 2, changed: true },
                );
                assert!(read(&store, &first.row).is_none());
                drop(store);
                let store = Store::open(&path, &key).unwrap();
                assert!(read(&store, &first.row).is_none());
                store
                    .read(|r| {
                        let history = r.accepted_operations_v2(&first.row)?;
                        assert_eq!(history.iter().filter(|entry| entry.origin == first.origin).count(), 2);
                        assert_eq!(history.iter().filter(|entry| entry.origin == other.origin).count(), 4);
                        Ok(())
                    })
                    .unwrap();
            }
        }

        #[test]
        fn a_competing_tombstone_is_retained_before_its_creation_and_survives_filtering() {
            let a = mutation(Table::Issues, Feature::Issues);
            let mut b = a.clone();
            b.origin = RowOrigin::Created { device: [2; 32], transaction: TransactionId([2; 16]) };
            let delete = edited(&b, 3, vec![user(2, Change::Delete)]);
            for tail in [[&delete, &b], [&b, &delete]] {
                let (_path_dir, path) = temp_db("v2-deferred-tombstone");
                let key = [5; 32];
                let store = Store::open_for_test(&path, &key).unwrap();
                for mutation in std::iter::once(&a).chain(tail) {
                    store.write(|w| w.apply_v2(mutation)).unwrap();
                }
                assert!(read(&store, &a.row).is_none());
                drop(store);
                let store = Store::open_for_test(&path, &key).unwrap();
                store
                    .write(|w| {
                        let mut history = w.accepted_operations_v2(&a.row)?;
                        history.retain(|op| op.origin == b.origin);
                        assert_eq!(history.len(), 3);
                        w.materialize_v2(&a.row, &history)?;
                        assert!(w.get(Table::Issues, a.row.id())?.is_none());
                        Ok(())
                    })
                    .unwrap();
            }
        }

        #[test]
        fn conflicting_creation_times_at_one_origin_hide_both_candidates() {
            let a = mutation(Table::Issues, Feature::Issues);
            let b = edited(&a, 2, vec![user(2, set("_creationTime", json!(2)))]);
            for [first, second] in [[&a, &b], [&b, &a]] {
                let (_store_dir, store_path) = temp_db("v2-marker-conflict");
                let store = Store::open_for_test(&store_path, &[5; 32]).unwrap();
                store.write(|w| w.apply_v2(first)).unwrap();
                assert!(read(&store, &a.row).is_some());
                assert_eq!(
                    store.write(|w| w.apply_v2(second)).unwrap(),
                    V2Apply::Quarantined { recorded: second.operations.len(), changed: true },
                );
                assert!(read(&store, &a.row).is_none());
                assert_eq!(store.read(|r| r.accepted_operations_v2(&a.row)).unwrap().len(), 3);
            }
        }

        #[test]
        fn filtered_materialization_removes_excluded_fields_and_cells() {
            let create = mutation(Table::DatabaseRows, Feature::Docs);
            let revoked =
                edited(&create, 2, vec![user(20, set("description", json!("revoked"))), user(20, cell("a", json!(1)))]);
            let kept = edited(&create, 3, vec![user(21, cell("b", Value::Null))]);
            let (_repair_dir, repair_path) = temp_db("v2-filtered");
            let repair = Store::open_for_test(&repair_path, &[5; 32]).unwrap();
            let (_clean_dir, clean_path) = temp_db("v2-clean");
            let clean = Store::open_for_test(&clean_path, &[5; 32]).unwrap();
            for store in [&repair, &clean] {
                store.write(|w| w.apply_v2(&create)).unwrap();
                store.write(|w| w.apply_v2(&kept)).unwrap();
            }
            repair.write(|w| w.apply_v2(&revoked)).unwrap();
            assert_eq!(read(&repair, &create.row).unwrap()["description"], "revoked");
            repair
                .write(|w| {
                    let mut history = w.accepted_operations_v2(&create.row)?;
                    history.retain(|op| op.transaction != revoked.transaction);
                    assert!(w.materialize_v2(&create.row, &history)?.changed);
                    Ok(())
                })
                .unwrap();
            assert_eq!(read(&repair, &create.row), read(&clean, &create.row));
        }

        #[test]
        fn signed_zero_winner_is_stored_in_both_orders() {
            let mut create = mutation(Table::Issues, Feature::Issues);
            create.operations[1] = user(1, set("_creationTime", json!(1.25)));
            let minus = edited(&create, 2, vec![user(2, set("number", json!(-0.0)))]);
            let plus = edited(&create, 3, vec![user(2, set("number", json!(0.0)))]);
            assert!(
                plus.operations[0].id(&create.origin, &create.row)
                    > minus.operations[0].id(&create.origin, &create.row)
            );
            for edits in [[&minus, &plus], [&plus, &minus]] {
                let (_store_dir, store_path) = temp_db("v2-signed-zero");
                let store = Store::open_for_test(&store_path, &[5; 32]).unwrap();
                store.write(|w| w.apply_v2(&create)).unwrap();
                for op in edits {
                    store.write(|w| w.apply_v2(op)).unwrap();
                }
                assert_eq!(read(&store, &create.row).unwrap()["number"].to_string(), "0.0");
            }
        }

        #[test]
        fn losing_edit_does_not_rewrite_whole_millisecond_rows() {
            let create = mutation(Table::Issues, Feature::Issues);
            let winning = edited(&create, 2, vec![user(3, set("title", json!("winner")))]);
            let losing = edited(&create, 3, vec![user(2, set("title", json!("loser")))]);
            let (_store_dir, store_path) = temp_db("v2-losing-edit");
            let store = Store::open_for_test(&store_path, &[5; 32]).unwrap();
            store.write(|w| w.apply_v2(&create)).unwrap();
            store.write(|w| w.apply_v2(&winning)).unwrap();
            let (applied, tracked) = store.write_tracked(|w| w.apply_v2(&losing)).unwrap();
            assert_eq!(applied, V2Apply::Applied { recorded: 1, changed: false });
            assert!(tracked.is_empty());
        }

        #[test]
        fn local_write_after_reopen_follows_the_durable_v2_clock() {
            let create = mutation(Table::Issues, Feature::Issues);
            let future = user(9_000_000_000_000, set("description", json!("ahead of wall time")));
            let edit = edited(&create, 2, vec![future.clone()]);
            let (_path_dir, path) = temp_db("v2-clock-reopen");
            let key = [5; 32];
            let store = Store::open(&path, &key).unwrap();
            store.write(|w| w.apply_v2(&create)).unwrap();
            store.write(|w| w.apply_v2(&edit)).unwrap();
            assert!(store.ops_since(0, 1).unwrap().0.is_empty());
            drop(store);

            let store = Store::open(&path, &key).unwrap();
            assert!(store.write(|w| Ok(w.tick())).unwrap() > future.hlc);
            assert!(store.ops_since(0, 1).unwrap().0.is_empty());
        }
    }

    fn obj(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    fn sync(from: &Store, to: &Store) {
        let (ops, _) = from.ops_since(0, 100_000).unwrap();
        to.write(|w| w.apply(&ops)).unwrap();
    }

    /// Two devices edit the same issue while offline, then swap changes in either order: both end
    /// with the same issue, each field set by whichever edit came last.
    #[test]
    fn two_devices_offline_converge() {
        let (_a_dir, a_path) = temp_db("sync-a");
        let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
        let (_b_dir, b_path) = temp_db("sync-b");
        let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
        let id = a
            .write(|w| w.insert(Table::Issues, obj(json!({"title": "Ship it", "status": "todo", "priority": 3}))))
            .unwrap();
        sync(&a, &b);
        assert_eq!(b.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["title"], "Ship it");

        // Offline: A renames it, then B changes the status and (later) the title too.
        a.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it on Friday"})))).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        b.write(|w| w.patch(Table::Issues, &id, obj(json!({"status": "in_progress"})))).unwrap();
        b.write(|w| w.patch(Table::Issues, &id, obj(json!({"priority": 1})))).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        b.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it on Monday"})))).unwrap();

        sync(&b, &a);
        sync(&a, &b);
        sync(&a, &b); // twice is harmless
        let on_a = a.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap();
        let on_b = b.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap();
        assert_eq!(on_a, on_b);
        assert_eq!(on_a["title"], "Ship it on Monday");
        assert_eq!(on_a["status"], "in_progress");
        assert_eq!(on_a["priority"], 1);
    }

    /// One device deletes an issue while the other edits it offline. Whichever happened last and
    /// whichever way the changes travel first, both end with no issue.
    #[test]
    fn a_delete_wins_over_an_offline_edit() {
        for edit_after_delete in [false, true] {
            for a_sends_first in [false, true] {
                let (_a_dir, a_path) = temp_db("delete-a");
                let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
                let (_b_dir, b_path) = temp_db("delete-b");
                let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
                let id =
                    a.write(|w| w.insert(Table::Issues, obj(json!({"title": "Ship it", "status": "todo"})))).unwrap();
                sync(&a, &b);
                let delete = || assert!(a.write(|w| w.delete(Table::Issues, &id)).unwrap().is_some());
                let edit = || {
                    drop(
                        b.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it now", "priority": 1}))))
                            .unwrap(),
                    )
                };
                if edit_after_delete {
                    delete();
                    std::thread::sleep(std::time::Duration::from_millis(3));
                    edit();
                } else {
                    edit();
                    std::thread::sleep(std::time::Duration::from_millis(3));
                    delete();
                }
                if a_sends_first {
                    sync(&a, &b);
                    sync(&b, &a);
                } else {
                    sync(&b, &a);
                    sync(&a, &b);
                }
                sync(&a, &b);
                for device in [&a, &b] {
                    assert_eq!(
                        device.read(|r| r.get(Table::Issues, &id)).unwrap(),
                        None,
                        "edit after delete: {edit_after_delete}, A first: {a_sends_first}"
                    );
                }
            }
        }
    }

    /// A device that hears of a row's changes and its tombstone in any order ends with no row, and a
    /// change arriving after the tombstone never brings it back.
    #[test]
    fn a_tombstone_is_final_whatever_order_changes_arrive_in() {
        let (_a_dir, a_path) = temp_db("tomb-a");
        let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
        let id = a.write(|w| w.insert(Table::Issues, obj(json!({"title": "Ship it", "status": "todo"})))).unwrap();
        a.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it on Friday"})))).unwrap();
        a.write(|w| w.delete(Table::Issues, &id)).unwrap();
        let (ops, _) = a.ops_since(0, 1000).unwrap();
        let (tombs, rest): (Vec<Op>, Vec<Op>) = ops.into_iter().partition(Op::is_tombstone);
        assert_eq!(tombs.len(), 1);

        let (_late_dir, late_path) = temp_db("tomb-late");
        let late = Store::open_for_test(&late_path, &[6u8; 32]).unwrap();
        assert_eq!(late.write(|w| w.apply(&rest)).unwrap(), rest.len());
        assert_eq!(late.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["title"], "Ship it on Friday");
        assert_eq!(late.write(|w| w.apply(&tombs)).unwrap(), 1);
        assert_eq!(late.read(|r| r.get(Table::Issues, &id)).unwrap(), None);

        let (_early_dir, early_path) = temp_db("tomb-early");
        let early = Store::open_for_test(&early_path, &[7u8; 32]).unwrap();
        early.write(|w| w.apply(&tombs)).unwrap();
        assert_eq!(early.write(|w| w.apply(&rest)).unwrap(), 0);
        assert_eq!(early.read(|r| r.get(Table::Issues, &id)).unwrap(), None);
        // Sync passes the tombstone and the changes it beat on, so a third device ends the same.
        let (_third_dir, third_path) = temp_db("tomb-third");
        let third = Store::open_for_test(&third_path, &[8u8; 32]).unwrap();
        sync(&early, &third);
        assert_eq!(third.read(|r| r.get(Table::Issues, &id)).unwrap(), None);
        assert_eq!(third.ops_since(0, 1000).unwrap().0.len(), rest.len() + 1);
    }

    fn rerun_nul_key_migration(conn: &rusqlite::Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            "delete from migrations where name = 'normalizeText/002-skip-nul-keys';
             drop view merge_ops;
             drop table ignored_nul_ops;",
        )
    }

    #[test]
    fn a_tombstone_with_a_legacy_nul_key_still_wins() {
        let (_path_dir, path) = temp_db("legacy-tombstone");
        let key = [5u8; 32];
        let old = Store::open_for_test(&path, &key).unwrap();
        let id = old.write(|w| w.insert(Table::Issues, obj(json!({"title": "before"})))).unwrap();
        let (_other_dir, other_path) = temp_db("legacy-tombstone-edit");
        let other = Store::open_for_test(&other_path, &[6u8; 32]).unwrap();
        sync(&old, &other);
        old.write(|w| {
            w.delete(Table::Issues, &id)?;
            w.conn().execute(
                "update ops set value = ?1 where id = ?2 and field = '_deleted'",
                [&json!({"ignored\0key": true}).to_string(), &id],
            )?;
            rerun_nul_key_migration(w.conn())?;
            Ok(())
        })
        .unwrap();
        let (history, _) = old.ops_since(0, 1000).unwrap();
        drop(old);
        let upgraded = Store::open_for_test(&path, &key).unwrap();
        assert_eq!(upgraded.ops_since(0, 1000).unwrap().0, history);
        let (tombstones, edits): (Vec<_>, Vec<_>) = history.into_iter().partition(Op::is_tombstone);
        assert_eq!(tombstones.len(), 1);
        other.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "offline edit"})))).unwrap();
        sync(&other, &upgraded);
        other.write(|w| w.apply(&tombstones)).unwrap();

        let (_fresh_dir, fresh_path) = temp_db("legacy-tombstone-fresh");
        let fresh = Store::open_for_test(&fresh_path, &[7u8; 32]).unwrap();
        fresh.write(|w| w.apply(&tombstones)).unwrap();
        assert_eq!(fresh.write(|w| w.apply(&edits)).unwrap(), 0);
        for store in [&upgraded, &other, &fresh] {
            assert!(store.read(|r| r.get(Table::Issues, &id)).unwrap().is_none());
        }
    }

    fn row_values(store: &Store, id: &str) -> Option<Value> {
        store.read(|r| r.get(Table::DatabaseRows, id)).unwrap().unwrap().get("values").cloned()
    }

    #[test]
    fn an_ignored_legacy_cell_does_not_return_on_the_next_merge() {
        let (_path_dir, path) = temp_db("legacy-cell-key");
        let key = [5u8; 32];
        let a = Store::open_for_test(&path, &key).unwrap();
        let (_b_dir, b_path) = temp_db("replay-cell-key");
        let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
        let id = a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values": {"name": "good"}})))).unwrap();
        let placeholder = krnl_core::new_id(Table::DatabaseRows);
        a.write(|w| {
            w.patch(Table::DatabaseRows, &id, obj(json!({"values": {"name": "good", "other": "placeholder"}})))?;
            w.conn()
                .execute("update ops set field = ?1 where seq = (select max(seq) from ops)", ["values.bad\0key"])?;
            let legacy = json!({"values": {"name": "good", "bad\0key": "placeholder"}});
            w.conn().execute("update databaseRows set doc = ?2 where id = ?1", [&id, &legacy.to_string()])?;
            w.conn().execute(
                "insert into databaseRows (id, created, doc) values (?1, 0, ?2)",
                [&placeholder, &json!({"values": {"bad\0key": "placeholder"}}).to_string()],
            )?;
            w.conn().execute(
                "insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, ?4, '\"placeholder\"')",
                rusqlite::params![
                    krnl_core::Hlc { millis: 2, counter: 0, device: 23 }.encode(),
                    Table::DatabaseRows.number(),
                    placeholder,
                    "values.bad\0key"
                ],
            )?;
            rerun_nul_key_migration(w.conn())?;
            Ok(())
        })
        .unwrap();
        drop(a);
        let a = Store::open_for_test(&path, &key).unwrap();
        sync(&a, &b);
        assert!(a.read(|r| r.get(Table::DatabaseRows, &placeholder)).unwrap().is_none());
        assert_eq!(row_values(&a, &id), Some(json!({"name": "good"})));
        assert_eq!(row_values(&a, &id), row_values(&b, &id));
        b.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values": {"name": "better"}})))).unwrap();
        sync(&b, &a);
        assert_eq!(row_values(&a, &id), Some(json!({"name": "better"})));
    }

    #[test]
    fn a_profile_with_unparsable_legacy_changes_still_opens() {
        let (_path_dir, path) = temp_db("normalize-damaged-ops");
        let key = [5u8; 32];
        let store = Store::open_for_test(&path, &key).unwrap();
        let legacy = json!({"bad\0key": "old", "keep": "new"});
        let damaged_value = r#"{"kept":"a\u0000b","#;
        let (damaged, valid, cells) = store
            .write(|w| {
                let fields = obj(json!({"description": {}, "title": "old"}));
                let damaged = w.insert(Table::Issues, fields.clone())?;
                let valid = w.insert(Table::Issues, fields)?;
                let cells = w.insert(Table::DatabaseRows, obj(json!({"values": {"a": "old", "b": "old"}})))?;
                let mut update = w.conn().prepare("update ops set value = ?3 where id = ?1 and field = ?2")?;
                update.execute((&damaged, "title", damaged_value))?;
                update.execute((&damaged, "description", &legacy.to_string()))?;
                update.execute((&valid, "description", &legacy.to_string()))?;
                // The invalid cell has no NUL marker. Restoring the other cell still reads it.
                update.execute((&cells, "values.a", "["))?;
                update.execute((&cells, "values.b", &legacy.to_string()))?;
                rerun_nul_key_migration(w.conn())?;
                Ok((damaged, valid, cells))
            })
            .unwrap();
        drop(store);
        let store = Store::open_for_test(&path, &key).unwrap();
        store
            .read(|r| {
                let op: String =
                    r.conn().query_row("select value from ops where id = ?1 and field = 'title'", [&damaged], |r| {
                        r.get(0)
                    })?;
                assert_eq!(op, damaged_value);
                assert_eq!(r.get(Table::Issues, &damaged)?.unwrap()["description"], json!({}));
                assert_eq!(r.get(Table::Issues, &valid)?.unwrap()["description"], json!({"keep": "new"}));
                assert_eq!(r.get(Table::DatabaseRows, &cells)?.unwrap()["values"], json!({"a": "old", "b": "old"}));
                Ok(())
            })
            .unwrap();
    }

    /// What a relation or computed refresh writes: the row's whole `values`, as this device holds
    /// it, with one cell set (krnl-api database_relations.rs, database_computed.rs).
    fn refresh(store: &Store, id: &str, cell: &str, value: Value) {
        let mut values = row_values(store, id).unwrap().as_object().unwrap().clone();
        values.insert(cell.into(), value);
        store.write(|w| w.patch(Table::DatabaseRows, id, obj(json!({ "values": values })))).unwrap();
    }

    /// Two devices change different cells of one database row offline: A edits the title by hand,
    /// and later B, still holding the old title, refreshes a computed cell by writing the row's
    /// whole values back. Whichever way the changes travel, both keep both cells (KOB-433).
    #[test]
    fn a_refresh_on_one_device_never_undoes_a_cell_edited_on_another() {
        for a_sends_first in [false, true] {
            let (_a_dir, a_path) = temp_db("cells-a");
            let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
            let (_b_dir, b_path) = temp_db("cells-b");
            let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
            let id = a
                .write(|w| {
                    w.insert(Table::DatabaseRows, obj(json!({"values": {"title": "Acme", "amount": 1}, "order": 1})))
                })
                .unwrap();
            sync(&a, &b);

            refresh(&a, &id, "title", json!("Acme Ltd"));
            std::thread::sleep(std::time::Duration::from_millis(3));
            refresh(&b, &id, "total", json!(100));

            if a_sends_first {
                sync(&a, &b);
                sync(&b, &a);
            } else {
                sync(&b, &a);
                sync(&a, &b);
            }
            for device in [&a, &b] {
                assert_eq!(
                    row_values(device, &id),
                    Some(json!({"title": "Acme Ltd", "amount": 1, "total": 100})),
                    "A first: {a_sends_first}"
                );
            }
        }
    }

    /// One cell edited on two devices: the later edit wins, as any field does. A cell removed on
    /// one device goes everywhere, and an empty values object reaches the other device as one.
    #[test]
    fn each_cell_is_merged_on_its_own() {
        let (_a_dir, a_path) = temp_db("cell-a");
        let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
        let (_b_dir, b_path) = temp_db("cell-b");
        let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
        let id = a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values": {}})))).unwrap();
        sync(&a, &b);
        assert_eq!(row_values(&b, &id), Some(json!({})));

        refresh(&a, &id, "status", json!("open"));
        refresh(&a, &id, "owner", json!("Bea"));
        sync(&a, &b);
        refresh(&a, &id, "status", json!("won"));
        std::thread::sleep(std::time::Duration::from_millis(3));
        refresh(&b, &id, "status", json!("lost"));
        let mut values = row_values(&b, &id).unwrap().as_object().unwrap().clone();
        values.remove("owner");
        b.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({ "values": values })))).unwrap();
        sync(&a, &b);
        sync(&b, &a);
        for device in [&a, &b] {
            assert_eq!(row_values(device, &id), Some(json!({"status": "lost"})));
        }

        // A whole values removed, then set again, travels as it was written.
        a.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values": null})))).unwrap();
        sync(&a, &b);
        assert_eq!(row_values(&b, &id), None);
        a.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values": {"status": "open"}})))).unwrap();
        sync(&a, &b);
        assert_eq!(row_values(&b, &id), Some(json!({"status": "open"})));
    }

    /// A whole values change (as an import writes one), a removal of the whole field, and changes
    /// of single cells settle the same whatever order they arrive in. A whole change to an object
    /// sets the cells it holds; only the removal clears the cells before it.
    #[test]
    fn whole_values_changes_and_cell_changes_settle_the_same_in_any_order() {
        let id = krnl_core::new_id(Table::DatabaseRows);
        let op = |millis: u64, field: &str, value: Option<Value>| Op {
            hlc: krnl_core::Hlc { millis, counter: 0, device: 0xabc }.encode(),
            table: Table::DatabaseRows.number(),
            id: id.clone(),
            field: field.into(),
            value,
        };
        let ops = [
            op(1, "_creationTime", Some(json!(1))),
            op(2, "values", Some(json!({"title": "old", "amount": 1, "gone": true}))),
            op(3, "values", None),
            op(4, "values.title", Some(json!("before the import"))),
            op(5, "values", Some(json!({"title": "imported", "amount": 2}))),
            op(6, "values.amount", None),
            op(7, "values.total", Some(json!(9))),
            op(8, "values", Some(json!({}))),
        ];
        let orders: [[usize; 8]; 4] =
            [[0, 1, 2, 3, 4, 5, 6, 7], [7, 6, 5, 4, 3, 2, 1, 0], [0, 4, 2, 7, 5, 3, 6, 1], [3, 5, 0, 7, 1, 6, 4, 2]];
        for order in orders {
            let (_store_dir, store_path) = temp_db("cells-order");
            let store = Store::open_for_test(&store_path, &[7u8; 32]).unwrap();
            for i in order {
                store.write(|w| w.apply(std::slice::from_ref(&ops[i]))).unwrap();
            }
            assert_eq!(row_values(&store, &id), Some(json!({"title": "imported", "total": 9})), "{order:?}");
        }
    }

    /// A change that comes back with its clock written another way (no leading zeros) is the same
    /// change: it is skipped as a copy, not logged again (which the log refuses), and a later
    /// change written that way still loses to a newer one here.
    #[test]
    fn a_change_sent_again_in_another_clock_spelling_is_a_copy() {
        let id = krnl_core::new_id(Table::Issues);
        let op = |hlc: &str, field: &str, value: Value| Op {
            hlc: hlc.into(),
            table: Table::Issues.number(),
            id: id.clone(),
            field: field.into(),
            value: Some(value),
        };
        let created = op("0000000000001-000000-0000000000000abc", "_creationTime", json!(1));
        let title = op("0000000000002-000000-0000000000000abc", "title", json!("first"));
        let (_dir, path) = temp_db("clock-spelling");
        let store = Store::open_for_test(&path, &[7u8; 32]).unwrap();
        assert_eq!(store.write(|w| w.apply(&[created, title])).unwrap(), 2);
        let again = op("2-0-abc", "title", json!("first"));
        assert_eq!(store.write(|w| w.apply(&[again])).unwrap(), 0);
        let newer = op("0000000000005-000000-0000000000000abc", "title", json!("newer"));
        let older = op("3-0-abc", "title", json!("older"));
        store.write(|w| w.apply(&[newer, older])).unwrap();
        let doc = store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap();
        assert_eq!(doc["title"], json!("newer"));
    }

    /// A change to `_id` (or another system name) is dropped: stored, it would replace the row's
    /// own id when the row is read.
    #[test]
    fn a_change_to_a_system_field_is_dropped() {
        let id = krnl_core::new_id(Table::Issues);
        let op = |millis: u64, field: &str, value: Value| Op {
            hlc: krnl_core::Hlc { millis, counter: 0, device: 0xabc }.encode(),
            table: Table::Issues.number(),
            id: id.clone(),
            field: field.into(),
            value: Some(value),
        };
        let (_dir, path) = temp_db("system-field");
        let store = Store::open_for_test(&path, &[7u8; 32]).unwrap();
        let ops = [
            op(1, "_creationTime", json!(1)),
            op(2, "title", json!("kept")),
            op(3, "_id", json!("someone else")),
            op(4, "_other", json!(true)),
        ];
        assert_eq!(store.write(|w| w.apply(&ops)).unwrap(), 2);
        let doc = store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap();
        assert_eq!(doc["_id"], json!(id));
        assert_eq!(doc.get("_other"), None);
        assert_eq!(doc["title"], json!("kept"));
    }

    /// A logged value that does not read as JSON stops the read rather than going out as None,
    /// which every other device would apply as "clear this field".
    #[test]
    fn an_unreadable_logged_value_is_refused_not_sent_as_a_clear() {
        let (_dir, path) = temp_db("unreadable-value");
        let store = Store::open_for_test(&path, &[7u8; 32]).unwrap();
        let id = store.write(|w| w.insert(Table::Issues, obj(json!({"title": "Ship it"})))).unwrap();
        let (ops, _) = store.ops_since(0, 1000).unwrap();
        assert!(ops.iter().any(|op| op.id == id && op.field == "title" && op.value == Some(json!("Ship it"))));
        store
            .write(|w| {
                w.conn().execute("update ops set value = '{not json' where id = ?1 and field = 'title'", [&id])?;
                Ok(())
            })
            .unwrap();
        let err = store.ops_since(0, 1000).unwrap_err();
        assert!(format!("{err:#}").contains("does not read as JSON"), "{err:#}");
    }

    /// A device that holds a row but none of its cells yet writes one cell (a refresh, say). The
    /// cells another device wrote earlier still count once they arrive (review-327).
    #[test]
    fn a_cell_written_before_the_others_arrive_keeps_them() {
        let (_a_dir, a_path) = temp_db("early-a");
        let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
        let (_b_dir, b_path) = temp_db("early-b");
        let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
        let id =
            a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values": {"title": "Acme"}, "order": 1})))).unwrap();
        let (ops, _) = a.ops_since(0, 1000).unwrap();
        let (cells, rest): (Vec<Op>, Vec<Op>) = ops.into_iter().partition(|op| op.field.starts_with("values"));
        b.write(|w| w.apply(&rest)).unwrap();
        assert_eq!(row_values(&b, &id), None);
        std::thread::sleep(std::time::Duration::from_millis(3));
        b.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values": {"total": 5}})))).unwrap();
        b.write(|w| w.apply(&cells)).unwrap();
        sync(&b, &a);
        for device in [&a, &b] {
            assert_eq!(row_values(device, &id), Some(json!({"title": "Acme", "total": 5})));
        }
    }

    /// A cell set to null travels as a null, not as its removal, however the change is carried:
    /// sync seals changes as JSON (review-327).
    #[test]
    fn a_null_cell_stays_a_null_after_travelling_as_json() {
        let (_a_dir, a_path) = temp_db("null-a");
        let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
        let (_b_dir, b_path) = temp_db("null-b");
        let b = Store::open_for_test(&b_path, &[6u8; 32]).unwrap();
        let id = a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values": {"amount": 1}})))).unwrap();
        a.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values": {"amount": null}})))).unwrap();
        let (ops, _) = a.ops_since(0, 1000).unwrap();
        let carried: Vec<Op> = serde_json::from_slice(&serde_json::to_vec(&ops).unwrap()).unwrap();
        assert_eq!(carried, ops);
        b.write(|w| w.apply(&carried)).unwrap();
        assert_eq!(row_values(&a, &id), Some(json!({"amount": null})));
        assert_eq!(row_values(&b, &id), row_values(&a, &id));
    }

    /// A row may not have a field the change log would read as one of its cells.
    #[test]
    fn a_field_named_like_a_cell_is_refused() {
        let (_a_dir, a_path) = temp_db("cell-name");
        let a = Store::open_for_test(&a_path, &[5u8; 32]).unwrap();
        assert!(a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values.title": "x"})))).is_err());
        let id = a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values": {"title": "Acme"}})))).unwrap();
        assert!(a.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values.title": "x"})))).is_err());
        assert_eq!(row_values(&a, &id), Some(json!({"title": "Acme"})));
        // Other tables keep any field name they had.
        a.write(|w| w.insert(Table::Issues, obj(json!({"values.title": "x"})))).unwrap();
    }
}
