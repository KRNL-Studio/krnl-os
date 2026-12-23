//! The facts that live product features still need from the retired v1 journal.
//!
//! Invariants
//!
//! Existing unclassified workspaces keep recording. Known peer attachments block hosted opens.
//! Prune requires stopped hosted operation, committed backfill, and no intervening local open.
//! A nonempty journal whose highest sequence is below the saved cursor blocks prune.
//! Backfill and prune preserve the row, tombstone, import and clock facts used by live readers.
//! File creation respects the ordinary opener's permission ceiling. Online copies can wait for a
//! backfill chunk, and offline replacement keeps a verified rollback until it commits.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use anyhow::{ensure, Result};
use krnl_core::{Hlc, Table};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Read, Store, Write};

const TEMPLATE_FIELDS: &[(Table, &[&str])] = &[
    (Table::Databases, &["properties"]),
    (Table::UiWidgets, &["description", "htmlBundle", "manifest", "title", "version"]),
    (Table::UiPages, &["icon", "pinned", "slug", "spec", "title", "version"]),
];
const BATCH_SIZE: i64 = 512;
const BATCH_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Deserialize, Serialize)]
pub struct PrunedOpsBatch {
    pub deleted: usize,
}

pub(crate) fn compact_clock(conn: &Connection) -> Result<Option<Hlc>> {
    let saved: Option<String> = conn
        .prepare_cached("select value from meta where key = 'compact_ops_hlc'")?
        .query_row([], |r| r.get(0))
        .optional()?;
    Ok(saved.as_deref().and_then(Hlc::decode))
}

pub(crate) fn remember_clock(conn: &Connection, hlc: Hlc) -> Result<()> {
    if Some(hlc) > compact_clock(conn)? {
        conn.prepare_cached("insert or replace into meta values ('compact_ops_hlc', ?1)")?.execute([hlc.encode()])?;
    }
    Ok(())
}

/// The optional sync tables are installed by the sync APIs. The journal and origins tables
/// are in the base schema, so their contents, not their existence, identify a replica.
pub(crate) fn has_sync_enrollment(conn: &Connection, path: &Path) -> Result<bool> {
    if has_peer_attachment(conn, path)? {
        return Ok(true);
    }
    let enrolled: bool = conn
        .prepare_cached(
            "select exists(select 1 from meta where key = 'sync_capture_v2'
                 union all select 1 from migrations where name >= 'sync/' and name < 'sync0'
                 union all select 1 from sync_journal_v2
                 union all select 1 from sync_origins_v2)",
        )?
        .query_row([], |r| r.get(0))?;
    Ok(enrolled)
}

/// Check attachment before migrations or any other writable SQLCipher open.
pub(crate) fn has_peer_attachment(conn: &Connection, path: &Path) -> Result<bool> {
    if metadata_flag(conn, "sync_profile_attached")? {
        return Ok(true);
    }
    has_sibling_peer(path)
}

pub(crate) fn has_sibling_peer(path: &Path) -> Result<bool> {
    let peer_db = path.with_file_name("sync.db");
    if path == peer_db {
        return Ok(false);
    }
    // A v1 profile opens its peer database beside the workspace database.
    match peer_db.metadata() {
        Ok(meta) => Ok(meta.is_file() && meta.len() != 0),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

fn metadata_flag(conn: &Connection, key: &str) -> Result<bool> {
    Ok(conn.prepare_cached("select exists(select 1 from meta where key = ?1)")?.query_row([key], |r| r.get(0))?)
}

fn hosted_confirmed(conn: &Connection) -> Result<bool> {
    metadata_flag(conn, "hosted_single_writer_confirmed")
}

pub(crate) fn enable_hosted_compaction(conn: &Connection) -> Result<bool> {
    if !hosted_confirmed(conn)? || hosted_reopened_locally(conn)? {
        return Ok(false);
    }
    conn.execute("insert or ignore into meta values ('hosted_compact_journal', '1')", [])?;
    Ok(true)
}

pub(crate) fn hosted_reopened_locally(conn: &Connection) -> Result<bool> {
    metadata_flag(conn, "hosted_journal_opened_locally")
}

pub(crate) fn note_local_journal_open(conn: &Connection) -> Result<()> {
    if hosted_confirmed(conn)? || metadata_flag(conn, "hosted_compact_journal")? || legacy_history_incomplete(conn)? {
        conn.execute("insert or ignore into meta values ('hosted_journal_opened_locally', '1')", [])?;
    }
    Ok(())
}

pub(crate) fn confirm_hosted_journal(conn: &Connection, path: &Path) -> Result<()> {
    ensure!(!hosted_reopened_locally(conn)?, "the hosted journal was opened locally");
    ensure!(!has_sync_enrollment(conn, path)?, "sync enrollment needs the full journal");
    conn.execute("insert or ignore into meta values ('hosted_single_writer_confirmed', '1')", [])?;
    Ok(())
}

pub(crate) fn check_prune_eligibility(conn: &Connection, path: &Path) -> Result<()> {
    ensure!(!hosted_reopened_locally(conn)?, "prune-ops refuses a hosted journal that was opened locally");
    ensure!(
        hosted_confirmed(conn)? && metadata_flag(conn, "hosted_compact_journal")?,
        "prune-ops requires a confirmed hosted single-writer workspace that has opened in compact mode"
    );
    ensure!(!has_sync_enrollment(conn, path)?, "sync enrollment needs the full journal");
    let cursor = backfill_cursor(conn)?;
    let max: Option<i64> = conn.prepare_cached("select max(seq) from ops")?.query_row([], |row| row.get(0))?;
    // An empty journal is normal after pruning. Rows below the cursor imply sequence reuse.
    ensure!(max.is_none_or(|seq| seq >= cursor), "prune-ops refuses legacy sequences below the backfill cursor");
    Ok(())
}

pub(crate) fn legacy_history_incomplete(conn: &Connection) -> Result<bool> {
    Ok(conn
        .prepare_cached("select exists(select 1 from meta where key = 'legacy_ops_incomplete')")?
        .query_row([], |row| row.get(0))?)
}

pub(crate) fn ensure_complete_legacy_history(conn: &Connection) -> Result<()> {
    ensure!(!legacy_history_incomplete(conn)?, "this workspace's legacy journal is incomplete");
    Ok(())
}

pub(crate) fn latest_legacy_clock(conn: &Connection) -> Result<Option<Hlc>> {
    let mut stmt = conn.prepare_cached("select hlc from ops order by hlc desc")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if let Some(clock) = Hlc::decode(row.get_ref(0)?.as_str()?) {
            return Ok(Some(clock));
        }
    }
    Ok(None)
}

const BACKFILL_ROWS: i64 = 50_000;
const CURSOR: &str = "compact_ops_backfill_seq";

fn backfill_cursor(conn: &Connection) -> Result<i64> {
    Ok(conn
        .prepare_cached("select cast(value as integer) from meta where key = ?1")?
        .query_row([CURSOR], |r| r.get(0))
        .optional()?
        .unwrap_or(0))
}

fn backfill_pending(conn: &Connection) -> Result<bool> {
    Ok(conn
        .prepare_cached("select exists(select 1 from ops where seq > ?1)")?
        .query_row([backfill_cursor(conn)?], |r| r.get(0))?)
}

/// Run after adoption and scrub migrations have read the original journal.
pub(crate) fn backfill_legacy_history(conn: &Connection) -> Result<()> {
    while backfill_batch(conn, BACKFILL_ROWS)? {}
    Ok(())
}

fn backfill_batch(conn: &Connection, limit: i64) -> Result<bool> {
    #[derive(Default)]
    struct History {
        deleted: bool,
        merged_change: bool,
        merged_delete: bool,
    }

    if !backfill_pending(conn)? {
        return Ok(false);
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let after = backfill_cursor(&tx)?;
    let mut last = after;
    let mut clock = None;
    let mut facts = BTreeMap::<String, History>::new();
    let mut workspaces = BTreeSet::new();
    {
        // Read by rowid once. Large field values are needed only for workspace references.
        let mut select = tx.prepare_cached(
            "select o.seq, o.hlc, o.tbl, o.id, o.field, case when o.field = 'workspaceId' then o.value end,
                    ignored.hlc is null
               from ops o left join ignored_nul_ops ignored using (hlc)
              where o.seq > ?1 order by o.seq limit ?2",
        )?;
        let mut rows = select.query((after, limit))?;
        while let Some(row) = rows.next()? {
            last = row.get(0)?;
            clock = clock.max(Hlc::decode(row.get_ref(1)?.as_str()?));
            let table: u32 = row.get(2)?;
            let id: String = row.get(3)?;
            let field = row.get_ref(4)?.as_str()?;
            let merged: bool = row.get(6)?;
            if table == Table::Workspaces.number() {
                workspaces.insert(id.clone());
            }
            if field == "workspaceId" {
                if let Some(value) = row.get::<_, Option<String>>(5)? {
                    if let Ok(workspace) = serde_json::from_str::<String>(&value) {
                        workspaces.insert(workspace);
                    }
                }
            }
            let history = facts.entry(id).or_default();
            history.deleted |= field == crate::TOMBSTONE;
            history.merged_change |= merged;
            history.merged_delete |= field == crate::TOMBSTONE && merged;
        }
    }
    {
        let mut remember = tx.prepare_cached(
            "insert into legacy_row_history values (?1, 1, ?2, ?3, ?4)
             on conflict(id) do update set saw_change = 1, saw_delete = max(saw_delete, excluded.saw_delete),
                  merged_change = max(merged_change, excluded.merged_change),
                  merged_delete = max(merged_delete, excluded.merged_delete)",
        )?;
        for (id, history) in facts {
            remember.execute((id, history.deleted, history.merged_change, history.merged_delete))?;
        }
        let mut remember = tx.prepare_cached("insert or ignore into known_workspaces values (?1)")?;
        for workspace in workspaces {
            remember.execute([workspace])?;
        }
    }
    if let Some(clock) = clock {
        remember_clock(&tx, clock)?;
    }
    tx.execute("insert or replace into meta values (?1, ?2)", (CURSOR, last.to_string()))?;
    if !backfill_pending(&tx)? {
        backfill_template_proofs(&tx)?;
    }
    tx.commit()?;
    Ok(true)
}

// A source-less built-in still needs every proof. Custom installs only need the original slug.
fn template_targets(conn: &Connection) -> Result<BTreeMap<(u32, String), bool>> {
    let mut targets = BTreeMap::new();
    let mut stmt = conn.prepare_cached(
        "select id, doc -> '$.template' from uiPages indexed by uiPages_legacy_history
          where json_type(doc, '$.template') = 'object'
            and (json_type(doc, '$.template.source') is null or coalesce(doc ->> '$.installKey', '') = '')",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let page: String = row.get(0)?;
        let template: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        let builtin = template.get("source").is_none() && template["id"] == "burn-tracker@v1";
        let first = template.pointer("/pages/0").and_then(Value::as_str).filter(|id| !id.is_empty()).unwrap_or(&page);
        targets.entry((Table::UiPages.number(), first.to_owned())).or_insert(false);
        if builtin {
            targets.insert((Table::UiPages.number(), page), true);
            for (table, key) in [(Table::Databases, "databases"), (Table::UiWidgets, "widgets")] {
                for item in template[key].as_array().into_iter().flatten() {
                    if let Some(id) = item["id"].as_str().filter(|id| krnl_core::id::is_id_of(id, table)) {
                        targets.insert((table.number(), id.to_owned()), true);
                    }
                }
            }
        }
    }
    Ok(targets)
}

fn backfill_template_proofs(conn: &Connection) -> Result<()> {
    let targets = template_targets(conn)?;
    forget_unreferenced_templates(conn, &targets)?;
    // Indexed per-row seeks, limited to surviving legacy installs and their referenced rows.
    let mut creation = conn.prepare_cached(
        "select min(hlc) from template_field_history where tbl = ?1 and id = ?2 and field = '_creationTime'",
    )?;
    let mut end = conn.prepare_cached(
        "select min(hlc) from template_field_history where tbl = ?1 and id = ?2 and field = 'workspaceId' and hlc >= ?3",
    )?;
    let mut first = conn.prepare_cached(
        "select hlc, value from template_field_history
          where tbl = ?1 and id = ?2 and field = ?3 and hlc between ?4 and ?5
            and (field in ('_creationTime', 'workspaceId') or value is not null)
          order by hlc limit 1",
    )?;
    let mut clear = conn.prepare_cached("delete from template_creation where tbl = ?1 and id = ?2")?;
    let mut save = conn.prepare_cached("insert into template_creation values (?1, ?2, ?3, ?4, ?5)")?;
    for ((table, id), full) in targets {
        let Some(start) = creation.query_row((table, &id), |row| row.get::<_, Option<String>>(0))? else { continue };
        let Some(last) = end.query_row((table, &id, &start), |row| row.get::<_, Option<String>>(0))? else { continue };
        let fields = if full {
            TEMPLATE_FIELDS.iter().find(|(t, _)| t.number() == table).map_or(&[][..], |(_, names)| *names)
        } else {
            &["slug"][..]
        };
        let mut proofs = Vec::new();
        for field in ["_creationTime", "workspaceId"].into_iter().chain(fields.iter().copied()) {
            let row = first
                .query_row((table, &id, field, &start, &last), |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })
                .optional()?;
            if let Some((hlc, value)) = row {
                proofs.push((field, hlc, value));
            }
        }
        clear.execute((table, &id))?;
        for (field, hlc, value) in proofs {
            save.execute((table, &id, field, hlc, value))?;
        }
    }
    Ok(())
}

fn forget_unreferenced_templates(conn: &Connection, targets: &BTreeMap<(u32, String), bool>) -> Result<()> {
    let existing = conn
        .prepare_cached("select distinct tbl, id from template_creation")?
        .query_map([], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut delete = conn.prepare_cached("delete from template_creation where tbl = ?1 and id = ?2")?;
    for key in existing {
        if !targets.contains_key(&key) {
            delete.execute((key.0, &key.1))?;
        }
    }
    Ok(())
}

impl Read<'_> {
    /// Sync protocols must never interpret missing journal history as an empty result.
    pub fn require_complete_journal(&self) -> Result<()> {
        ensure_complete_legacy_history(self.conn())
    }

    pub(crate) fn require_sync_writer(&self) -> Result<()> {
        self.require_complete_journal()?;
        ensure!(self.records_legacy_ops(), "sync needs a store opened with the full legacy journal");
        Ok(())
    }

    pub fn records_legacy_ops(&self) -> bool {
        self.record_legacy_ops
    }

    pub fn may_have_unlogged_rows(&self) -> Result<bool> {
        Ok(!self.records_legacy_ops() || legacy_history_incomplete(self.conn())?)
    }

    /// The old importer checks historical workspace references, including ones since removed.
    pub fn workspace_in_history(&self, id: &str) -> Result<bool> {
        let encoded = serde_json::to_string(id)?;
        Ok(self
            .conn
            .prepare_cached(
                "select exists(select 1 from known_workspaces where id = ?1
                   union all select 1 from known_rows where id = ?1
                   union all select 1 from ops where field = 'workspaceId' and value = ?2
                      and seq > case when ?3 then 0 else coalesce(
                        (select cast(value as integer) from meta where key = 'compact_ops_backfill_seq'), 0)
                      end)",
            )?
            .query_row(params![id, encoded, self.records_legacy_ops()], |r| r.get(0))?)
    }

    pub fn row_in_legacy_history(&self, id: &str) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached("select exists(select 1 from known_rows where id = ?1)")?
            .query_row([id], |r| r.get(0))?)
    }
}

impl Write<'_> {
    /// Written in the same transaction as the first omitted or pruned shared operation.
    pub(crate) fn mark_legacy_history_incomplete(&self) -> Result<()> {
        self.conn.prepare_cached("insert or ignore into meta values ('legacy_ops_incomplete', '1')")?.execute([])?;
        Ok(())
    }

    pub(crate) fn forget_obsolete_template_proofs(
        &self,
        table: Table,
        before: &crate::Doc,
        after: Option<&crate::Doc>,
    ) -> Result<()> {
        if table != Table::UiPages || self.records_legacy_ops() {
            return Ok(());
        }
        let template = before.get("template").filter(|t| t.is_object());
        let key = before.get("installKey");
        let was_legacy = template
            .is_some_and(|t| t.get("source").is_none() || key.is_none_or(|k| k.is_null() || k.as_str() == Some("")));
        if !was_legacy || after.is_some_and(|row| row.get("template") == template && row.get("installKey") == key) {
            return Ok(());
        }
        let has_proofs: bool =
            self.conn.prepare_cached("select exists(select 1 from template_creation)")?.query_row([], |r| r.get(0))?;
        if has_proofs {
            forget_unreferenced_templates(self.conn, &template_targets(self.conn)?)?;
        }
        Ok(())
    }

    pub(crate) fn remember_deleted_row(&self, table: Table, id: &str) -> Result<()> {
        if !crate::docs::local_write_table(table) {
            self.mark_legacy_history_incomplete()?;
            self.conn
                .prepare_cached(
                    "insert into legacy_row_history values (?1, 1, 1, 1, 1)
                   on conflict(id) do update set saw_change = 1, saw_delete = 1, merged_change = 1, merged_delete = 1",
                )?
                .execute([id])?;
        }
        Ok(())
    }

    pub(crate) fn remember_workspace(&self, id: &str) -> Result<()> {
        self.conn.prepare_cached("insert or ignore into known_workspaces values (?1)")?.execute([id])?;
        Ok(())
    }
}

impl Store {
    pub fn records_legacy_ops(&self) -> bool {
        self.record_legacy_ops
    }

    /// Bind the journal to a sync profile even when the peer database lives elsewhere.
    pub fn register_sync_profile(&self) -> Result<()> {
        self.write(|w| {
            w.require_sync_writer()?;
            w.conn().execute("insert or ignore into meta values ('sync_profile_attached', '1')", [])?;
            Ok(())
        })
    }

    /// Preflight sync setup before creating or mutating a separate peer database.
    pub fn require_sync_writer(&self) -> Result<()> {
        self.read(|r| r.require_sync_writer())
    }

    pub fn legacy_history_pending(&self) -> Result<bool> {
        if self.records_legacy_ops() {
            return Ok(false);
        }
        self.read(|r| backfill_pending(r.conn()))
    }

    #[cfg(any(test, feature = "testkit"))]
    pub fn stop_recording_legacy_ops(&mut self) -> Result<()> {
        ensure!(!self.read(|r| has_sync_enrollment(r.conn(), self.path()))?, "sync enrollment needs the full journal");
        let conn = self.writer.get_mut().unwrap();
        backfill_legacy_history(conn)?;
        confirm_hosted_journal(conn, self._lock.path())?;
        ensure!(enable_hosted_compaction(conn)?, "test workspace cannot use compact mode");
        self.record_legacy_ops = false;
        Ok(())
    }

    /// Finish one durable chunk while the core serves using the still-present old journal.
    pub fn backfill_legacy_history_batch(&self) -> Result<bool> {
        let conn = self.writer.lock().unwrap_or_else(|err| err.into_inner());
        if self.records_legacy_ops() || self.writes_closed() || !backfill_pending(&conn)? {
            return Ok(false);
        }
        if !legacy_history_incomplete(&conn)? && has_sync_enrollment(&conn, self.path())? {
            return Ok(false);
        }
        let processed = backfill_batch(&conn, BACKFILL_ROWS)?;
        if let Some(clock) = compact_clock(&conn)? {
            self.clock.lock().unwrap().observe(clock);
        }
        Ok(processed)
    }

    /// Release the writer between batches. Readers keep the old journal until backfill finishes.
    /// A retry picks up the remaining rows. This only changes the old log.
    pub fn prune_legacy_ops_batch(&self, confirm_single_writer: bool) -> Result<PrunedOpsBatch> {
        self.write(|w| {
            w.ensure_baseline_writable_v2()?;
            ensure!(!self.records_legacy_ops(), "the workspace is still recording the full legacy log");
            check_prune_eligibility(w.conn(), self.path())?;
            ensure!(confirm_single_writer, "confirm this workspace has never used a sync profile before pruning");
            ensure!(!backfill_pending(w.conn())?, "legacy history backfill is still running");
            let mut select = w.conn.prepare_cached("select seq, octet_length(value) from ops order by seq limit ?1")?;
            let mut batch = select.query([BATCH_SIZE])?;
            let mut cutoff = None;
            let mut bytes = 0;
            while let Some(row) = batch.next()? {
                bytes += row.get::<_, Option<u64>>(1)?.unwrap_or(0);
                if cutoff.is_some() && bytes > BATCH_BYTES {
                    break;
                }
                cutoff = Some(row.get::<_, i64>(0)?);
            }
            drop(batch);
            if cutoff.is_some() {
                w.mark_legacy_history_incomplete()?;
            }
            let deleted = cutoff
                .map_or(Ok(0), |last| w.conn.prepare_cached("delete from ops where seq <= ?1")?.execute([last]))?;
            if !w.conn.prepare_cached("select exists(select 1 from ops)")?.query_row([], |row| row.get::<_, bool>(0))? {
                w.conn.prepare_cached("delete from ignored_nul_ops")?.execute([])?;
            }
            Ok(PrunedOpsBatch { deleted })
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Op, TOMBSTONE};
    use krnl_core::{new_id, Hlc};
    use serde_json::{json, Value};

    #[test]
    fn local_open_writes_the_same_fields_values_and_clocks() {
        let (_dir, path) = temp_db("desktop-ops");
        let store = Store::open(&path, &[9; 32]).unwrap();
        let device = u64::from_str_radix(store.device(), 16).unwrap();
        let millis = 4_102_444_800_000; // Pin the HLC above the wall clock.
        store.clock.lock().unwrap().observe(Hlc { millis, counter: 0, device });
        let table = Table::DatabaseRows;
        let id = new_id(table);
        store
            .write(|w| {
                w.insert_moved(
                    table,
                    &id,
                    1.0,
                    json!({"values":{"a":1},"workspaceId":"home"}).as_object().unwrap().clone(),
                )?;
                w.patch(table, &id, json!({"values":{"b":2}}).as_object().unwrap().clone())?;
                w.delete(table, &id)?;
                Ok(())
            })
            .unwrap();
        let expected = [
            ("_creationTime", Some(json!(1))),
            ("values", Some(json!({}))),
            ("values.a", Some(json!(1))),
            ("workspaceId", Some(json!("home"))),
            ("values.b", Some(json!(2))),
            ("values.a", None),
            (TOMBSTONE, Some(json!(true))),
        ];
        let (actual, last) = store.ops_since(0, 100).unwrap();
        assert_eq!(last, expected.len() as i64);
        let expected: Vec<_> = expected
            .into_iter()
            .enumerate()
            .map(|(i, (field, value))| Op {
                hlc: Hlc { millis, counter: i as u32 + 1, device }.encode(),
                table: table.number(),
                id: id.clone(),
                field: field.into(),
                value,
            })
            .collect();
        assert_eq!(serde_json::to_vec(&actual).unwrap(), serde_json::to_vec(&expected).unwrap());
        assert!(store.prune_legacy_ops_batch(true).is_err());
    }

    #[test]
    fn compact_open_backfills_and_pruning_preserves_creation_proofs() {
        let (_dir, path) = temp_db("hosted-ops");
        let store = Store::open_for_test(&path, &[9; 32]).unwrap();
        let table = Table::UiPages;
        let page = store
            .write(|w| {
                let page = w.insert(
                    table,
                    doc(json!({
                        "slug":"original", "workspaceId":"home", "template":{"id":"custom@v1"}
                    })),
                )?;
                for i in 0..BATCH_SIZE {
                    w.patch(table, &page, json!({"editedAt":i}).as_object().unwrap().clone())?;
                }
                Ok(page)
            })
            .unwrap();
        drop(store);
        let store = open_compact(&path, &[9; 32]);
        assert!(!store.records_legacy_ops());
        let issue_table = Table::Issues;
        let issue = new_id(issue_table);
        let before = store.ops_since(0, 10_000).unwrap().1;
        let ((), writes) = store
            .write_tracked(|w| {
                w.insert_moved(
                    issue_table,
                    &issue,
                    42.0,
                    json!({"workspaceId":"home","title":"Should not be logged"}).as_object().unwrap().clone(),
                )?;
                w.patch(issue_table, &issue, json!({"title":"Still not logged"}).as_object().unwrap().clone())?;
                w.delete(issue_table, &issue)?;
                w.patch(table, &page, json!({"slug":"renamed","editedAt":-1}).as_object().unwrap().clone())?;
                Ok(())
            })
            .unwrap();
        assert!(!writes.is_empty());
        assert!(store.retained_ops_for_test(before, 10_000).unwrap().0.is_empty());
        let page_before = store.read(|r| r.get(table, &page)).unwrap();
        let first = store.prune_legacy_ops_batch(true).unwrap();
        assert_eq!(first.deleted as i64, BATCH_SIZE);
        // Stop after one transaction and resume on the same workspace.
        drop(store);
        let store = open_compact(&path, &[9; 32]);
        assert_eq!(store.prune_legacy_ops_batch(true).unwrap().deleted, 4);
        assert_eq!(store.prune_legacy_ops_batch(true).unwrap().deleted, 0);
        assert!(store.retained_ops_for_test(0, 10_000).unwrap().0.is_empty());
        store
            .write(|w| {
                assert!(w.moved_in_already(&issue)?);
                assert!(w.tombstoned(&issue)?);
                assert!(w.get(issue_table, &issue)?.is_none());
                assert_eq!(w.get(table, &page)?, page_before);
                assert_eq!(w.created_field(table, &page, "slug")?, Some(Value::from("original")));
                assert_eq!(w.created_initial_field(table, &page, "icon")?, Some(None));
                w.delete(table, &page)?;
                assert_eq!(w.created_field(table, &page, "slug")?, None);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn opening_an_enrolled_workspace_keeps_its_full_log() {
        let (_dir, path) = temp_db("hosted-sync-ops");
        let store = Store::open_for_test(&path, &[9; 32]).unwrap();
        store.write(|w| w.enable_sync_capture_v2([1; 32])).unwrap();
        drop(store);
        let store = open_compact(&path, &[9; 32]);
        assert!(store.records_legacy_ops());
        assert!(store.prune_legacy_ops_batch(true).is_err());
    }

    #[test]
    fn journal_and_origins_independently_require_legacy_recording() {
        let key = [9; 32];
        let table = Table::Issues;
        let id = new_id(table);
        for seed in [
            "insert into sync_journal_v2 (op_id,tbl,id,transaction_id) values (x'01',?1,?2,zeroblob(16))",
            "insert into sync_origins_v2 (tbl,id,origin) values (?1,?2,'replica')",
        ] {
            let (_dir, path) = temp_db("sync-present-without-capture");
            let store = open_compact(&path, &key);
            assert!(!store.records_legacy_ops());
            store.write(|w| Ok(w.conn().execute(seed, (table.number(), &id))?)).unwrap();
            assert!(store.prune_legacy_ops_batch(true).unwrap_err().to_string().contains("sync enrollment"));
            drop(store);
            let store = open_compact(&path, &key);
            assert!(store.records_legacy_ops());
            assert!(store.prune_legacy_ops_batch(true).is_err());
            store.write(|w| w.insert(Table::Workspaces, Default::default())).unwrap();
            assert_eq!(store.ops_since(0, 10).unwrap().0.len(), 1);
        }
    }

    fn open_compact(path: &Path, key: &[u8; 32]) -> Store {
        let open = || Store::open_for_serving(crate::DbLock::take(path).unwrap(), path, key, true).unwrap();
        let mut store = open();
        let unclassified =
            store.read(|r| Ok(!hosted_confirmed(r.conn())? && !has_sync_enrollment(r.conn(), path)?)).unwrap();
        if unclassified {
            Store::confirm_hosted_single_writer(store.into_lock(), path, key).unwrap();
            store = open();
        }
        while store.backfill_legacy_history_batch().unwrap() {}
        store
    }

    fn doc(value: Value) -> crate::Doc {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn backfill_resumes_by_sequence_and_survives_pruning_out_of_order_clocks() {
        let (_dir, path) = temp_db("compact-resume");
        let key = [9; 32];
        let table = Table::Issues;
        let id = new_id(table);
        let ignored = new_id(table);
        let highest = Hlc { millis: 4_102_444_800_000, counter: 1, device: 1 };
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .write(|w| {
                let mut insert =
                    w.conn().prepare_cached("insert into ops (hlc,tbl,id,field,value) values (?1,?2,?3,?4,?5)")?;
                insert.execute((highest.encode(), table.number(), &id, "workspaceId", "\"first\""))?;
                insert.execute(("broken HLC", table.number(), &id, "workspaceId", "\"second\""))?;
                for i in 0..BATCH_SIZE {
                    let clock = Hlc { millis: 1, counter: i as u32, device: 1 }.encode();
                    let (row, field, value) = match i {
                        0 => (&ignored, TOMBSTONE, "true"),
                        1 => (&id, "workspaceId", "42"),
                        2 => (&id, "workspaceId", "{"),
                        _ => (&id, "title", "\"same\""),
                    };
                    insert.execute((&clock, table.number(), row, field, value))?;
                    if i == 0 {
                        w.conn().execute("insert into ignored_nul_ops values (?1)", [&clock])?;
                    }
                }
                Ok(())
            })
            .unwrap();
        Store::confirm_hosted_single_writer(store.into_lock(), &path, &key).unwrap();
        let lock = crate::DbLock::take(&path).unwrap();
        let store = Store::open_for_serving(lock, &path, &key, true).unwrap();
        assert!(store.legacy_history_pending().unwrap());
        assert!(store.prune_legacy_ops_batch(true).is_err());
        assert!(store.read(|r| r.workspace_in_history("second")).unwrap());
        {
            let conn = store.writer.lock().unwrap();
            assert!(backfill_batch(&conn, 1).unwrap());
            assert_eq!(backfill_cursor(&conn).unwrap(), 1);
            assert_eq!(compact_clock(&conn).unwrap(), Some(highest));
        }
        let lock = store.into_lock();
        let store = Store::open_for_serving(lock, &path, &key, true).unwrap();
        assert!(store.legacy_history_pending().unwrap());
        assert_eq!(store.read(|r| backfill_cursor(r.conn())).unwrap(), 1);
        assert!(store.backfill_legacy_history_batch().unwrap());
        assert!(!store.backfill_legacy_history_batch().unwrap());
        store
            .write(|w| {
                assert!(w.workspace_in_history("first")?);
                assert!(w.workspace_in_history("second")?);
                assert!(!w.workspace_in_history("42")?);
                assert!(w.row_in_legacy_history(&ignored)?);
                assert!(!w.moved_in_already(&ignored)?);
                assert!(!w.tombstoned(&ignored)?);
                Ok(())
            })
            .unwrap();
        assert_eq!(store.prune_legacy_ops_batch(true).unwrap().deleted as i64, BATCH_SIZE);
        let cursor = store.read(|r| backfill_cursor(r.conn())).unwrap();
        store
            .write(|w| {
                w.conn().execute_batch(
                    "create trigger forbid_rescan before insert on legacy_row_history
                 begin select raise(abort, 'backfill unexpectedly ran again'); end;",
                )?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = open_compact(&path, &key);
        assert_eq!(store.read(|r| backfill_cursor(r.conn())).unwrap(), cursor);
        assert_eq!(store.prune_legacy_ops_batch(true).unwrap().deleted, 2);
        store
            .write(|w| {
                assert!(w.row_in_legacy_history(&ignored)?);
                assert!(!w.moved_in_already(&ignored)?);
                assert!(!w.tombstoned(&ignored)?);
                assert!(w.conn().query_row(
                    "select exists(select 1 from deleted_rows where id=?1)",
                    [&ignored],
                    |r| r.get::<_, bool>(0)
                )?);
                assert_eq!(w.conn().query_row("select count(*) from ignored_nul_ops", [], |r| r.get::<_, u64>(0))?, 0);
                w.conn().execute_batch("drop trigger forbid_rescan")?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = open_compact(&path, &key);
        let written = store.write(|w| Ok(w.tick())).unwrap();
        assert!(written > highest);
        drop(store);

        let store = open_compact(&path, &key);
        assert_eq!(store.read(|r| backfill_cursor(r.conn())).unwrap(), cursor);
        assert!(store.write(|w| Ok(w.tick())).unwrap() > written);
    }

    #[test]
    fn a_pruned_workspace_cannot_replay_an_older_title_in_legacy_mode() {
        let (_dir, path) = temp_db("pruned-replay");
        let key = [9; 32];
        let table = Table::Issues;
        let legacy = Store::open_with_legacy_ops(&path, &key).unwrap();
        let issue = legacy.write(|w| w.insert(table, doc(json!({"title":"old"})))).unwrap();
        let (older, _) = legacy.ops_since(0, 10).unwrap();
        let update = older.into_iter().find(|op| op.field == "title").unwrap();
        legacy.write(|w| w.patch(table, &issue, doc(json!({"title":"new"})))).unwrap();
        drop(legacy);

        let store = open_compact(&path, &key);
        assert!(store.prune_legacy_ops_batch(false).is_err());
        assert!(!store.retained_ops_for_test(0, 10).unwrap().0.is_empty());
        assert!(store.prune_legacy_ops_batch(true).unwrap().deleted > 0);
        assert!(store.retained_ops_for_test(0, 10).unwrap().0.is_empty());
        drop(store);
        let replay = Store::open_with_legacy_ops(&path, &key).and_then(|store| store.write(|w| w.apply(&[update])));
        assert!(replay.unwrap_err().to_string().contains("legacy journal is incomplete"));
        let store = open_compact(&path, &key);
        assert_eq!(store.read(|r| r.get_field(table, &issue, "title")).unwrap(), Some(json!("new")));
    }

    #[test]
    fn the_first_omitted_shared_write_marks_the_journal_only_on_commit() {
        let (_dir, path) = temp_db("omitted-history");
        let key = [9; 32];
        let store = open_compact(&path, &key);
        let rollback = store.write(|w| -> Result<()> {
            w.insert(Table::Issues, Default::default())?;
            anyhow::bail!("roll back the first omitted operation")
        });
        assert!(rollback.is_err());
        store.read(|r| r.require_complete_journal()).unwrap();
        drop(store);
        let store = open_compact(&path, &key);
        store.write(|w| w.insert(Table::Issues, Default::default())).unwrap();
        drop(store);
        assert!(Store::open_with_legacy_ops(&path, &key).err().unwrap().to_string().contains("journal is incomplete"));
    }

    #[test]
    fn deleting_a_modern_template_does_not_sweep_unrelated_proofs() {
        let (_dir, path) = temp_db("modern-template-deletion");
        let store = open_compact(&path, &[9; 32]);
        store
            .write(|w| {
                let page = w.insert(
                    Table::UiPages,
                    doc(json!({
                        "workspaceId":"home", "installKey":"modern", "template":{"source":"custom"}
                    })),
                )?;
                w.conn().execute(
                    "insert into template_creation values (?1, 'unrelated', 'slug', 'fixture', null)",
                    [Table::UiPages.number()],
                )?;
                w.delete(Table::UiPages, &page)?;
                assert_eq!(
                    w.conn().query_row("select count(*) from template_creation", [], |r| r.get::<_, u64>(0))?,
                    1
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn compact_writes_keep_no_new_template_payloads_or_local_workspace_references() {
        let (_dir, path) = temp_db("compact-creation");
        let store = open_compact(&path, &[9; 32]);
        store
            .write(|w| {
                w.insert(Table::UiPages, doc(json!({"workspaceId":"shared", "spec":{"name":"page"}})))?;
                w.insert(Table::UiWidgets, doc(json!({"workspaceId":"shared", "htmlBundle":"html"})))?;
                let local = w.insert(Table::DatabaseRelationEdges, doc(json!({"workspaceId":"local"})))?;
                w.patch(Table::DatabaseRelationEdges, &local, doc(json!({"workspaceId":"edited"})))?;
                assert!(w.workspace_in_history("shared")?);
                assert!(!w.workspace_in_history("local")?);
                assert!(!w.workspace_in_history("edited")?);
                assert_eq!(
                    w.conn().query_row("select count(*) from template_creation", [], |r| r.get::<_, u64>(0))?,
                    0
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_compact_store_reopens_above_its_last_committed_clock() {
        let (_dir, path) = temp_db("compact-clock");
        let key = [9; 32];
        let store = open_compact(&path, &key);
        let future = Hlc { millis: 4_102_444_800_000, counter: 0, device: 0 };
        store.clock.lock().unwrap().observe(future);
        let written = store.write(|w| Ok(w.tick())).unwrap();
        assert!(written > future);
        drop(store);
        let store = open_compact(&path, &key);
        let next = store.write(|w| Ok(w.tick())).unwrap();
        assert!(next > written);
        assert!(store.retained_ops_for_test(0, 10).unwrap().0.is_empty());
    }
}
