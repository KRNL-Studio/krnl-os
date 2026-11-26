//! The facts that live product features still need from the retired v1 journal.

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
    let saved: Option<String> =
        conn.query_row("select value from meta where key = 'compact_ops_hlc'", [], |r| r.get(0)).optional()?;
    Ok(saved.as_deref().and_then(Hlc::decode))
}

pub(crate) fn remember_clock(conn: &Connection, hlc: &str) -> Result<()> {
    conn.execute(
        "insert into meta values ('compact_ops_hlc', ?1)
          on conflict(key) do update set value = excluded.value where value < excluded.value",
        [hlc],
    )?;
    Ok(())
}

/// Run after the old schema's adoption and scrub migrations have used the full journal.
pub(crate) fn backfill_legacy_history(conn: &Connection) -> Result<()> {
    let (last_seq, newest): (Option<i64>, Option<String>) =
        conn.query_row("select (select max(seq) from ops), (select max(hlc) from ops)", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    let Some(newest) = newest else { return Ok(()) };
    // A legacy opt-in may have received a new entry with an older HLC.
    let cursor = format!("{}:{newest}", last_seq.unwrap_or(0));
    let previous: Option<String> =
        conn.query_row("select value from meta where key = 'compact_ops_backfill'", [], |r| r.get(0)).optional()?;
    if previous.as_ref() == Some(&cursor) {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    // Some old callers read raw ops and some read merge_ops, which ignores malformed keys.
    tx.execute_batch(
        "insert into legacy_row_history
           select id, 1, max(field = '_deleted'), max(ignored.hlc is null),
                  max(field = '_deleted' and ignored.hlc is null)
             from ops left join ignored_nul_ops ignored using (hlc) group by id
           on conflict(id) do update set
             saw_change = 1, saw_delete = max(saw_delete, excluded.saw_delete),
             merged_change = max(merged_change, excluded.merged_change),
             merged_delete = max(merged_delete, excluded.merged_delete);",
    )?;
    tx.execute(
        "insert or ignore into known_workspaces select id from ops where tbl = ?1",
        [Table::Workspaces.number()],
    )?;
    tx.execute_batch(
        "insert or ignore into known_workspaces
           select case when json_valid(value) then value ->> '$' end
             from ops where field = 'workspaceId';",
    )?;
    for &(table, fields) in TEMPLATE_FIELDS {
        let fields = fields.iter().map(|field| format!("'{field}'")).collect::<Vec<_>>().join(", ");
        tx.execute(
            &format!(
                "insert or ignore into template_creation
                   select o.tbl, o.id, o.field, o.hlc, o.value from ops o
                    where o.tbl = ?1 and o.field in ('_creationTime', 'workspaceId', {fields})
                      and o.hlc = (
                          select min(f.hlc) from ops f
                           where f.id = o.id and f.tbl = o.tbl and f.field = o.field
                             and (f.field = '_creationTime' or f.hlc >= (
                                  select min(c.hlc) from ops c
                                   where c.id = o.id and c.tbl = o.tbl and c.field = '_creationTime'))
                             and (f.field in ('_creationTime', 'workspaceId') or f.value is not null)
                      )"
            ),
            [table.number()],
        )?;
    }
    if Hlc::decode(&newest).is_some() {
        remember_clock(&tx, &newest)?;
    }
    tx.execute("insert or replace into meta values ('compact_ops_backfill', ?1)", [cursor])?;
    tx.commit()?;
    Ok(())
}

impl Read<'_> {
    pub fn records_legacy_ops(&self) -> bool {
        self.record_legacy_ops
    }

    /// The old importer checks historical workspace references, including ones since removed.
    pub fn workspace_in_history(&self, id: &str) -> Result<bool> {
        let encoded = serde_json::to_string(id)?;
        Ok(self
            .conn
            .prepare_cached(
                "select exists(select 1 from known_workspaces where id = ?1
                   union all select 1 from known_rows where id = ?1
                   union all select 1 from ops where ?3 and field = 'workspaceId' and value = ?2)",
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
    /// Remember the immutable inputs that a legacy template install uses to prove its origin.
    pub(crate) fn remember_template_creation(
        &self,
        table: Table,
        id: &str,
        created: &Value,
        doc: &crate::Doc,
    ) -> Result<()> {
        let Some((_, fields)) = TEMPLATE_FIELDS.iter().find(|(t, _)| *t == table) else { return Ok(()) };
        let mut insert = self.conn.prepare_cached("insert into template_creation values (?1, ?2, ?3, ?4, ?5)")?;
        let mut record = |field: &str, value: &Value| -> Result<()> {
            insert.execute(params![table.number(), id, field, self.tick().encode(), value.to_string()])?;
            Ok(())
        };
        record("_creationTime", created)?;
        for field in fields.iter().copied().chain(["workspaceId"]) {
            if let Some(value) = doc.get(field) {
                record(field, value)?;
            }
        }
        Ok(())
    }

    pub(crate) fn remember_deleted_row(&self, table: Table, id: &str) -> Result<()> {
        if !crate::docs::local_write_table(table) {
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

    #[cfg(any(test, feature = "testkit"))]
    pub fn stop_recording_legacy_ops(&mut self) -> Result<()> {
        ensure!(self.read(|r| r.sync_capture_device_v2())?.is_none(), "sync capture needs the full journal");
        let conn = self.writer.get_mut().unwrap();
        backfill_legacy_history(conn)?;
        self.record_legacy_ops = false;
        Ok(())
    }

    /// Release the writer between batches. Backfill ran before this store opened for use.
    /// A retry picks up the remaining rows. This only changes the old log.
    pub fn prune_legacy_ops_batch(&self) -> Result<PrunedOpsBatch> {
        ensure!(!self.records_legacy_ops(), "the workspace is still recording the full legacy log");
        self.write(|w| {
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
            let deleted = match cutoff {
                Some(last) => w.conn.prepare_cached("delete from ops where seq <= ?1")?.execute([last])?,
                None => 0,
            };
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
    fn legacy_opt_in_writes_the_same_fields_values_and_clocks() {
        let (_dir, path) = temp_db("desktop-ops");
        let store = Store::open_for_test(&path, &[9; 32]).unwrap();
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
        assert!(store.prune_legacy_ops_batch().is_err());
    }

    #[test]
    fn compact_open_backfills_and_pruning_preserves_creation_proofs() {
        let (_dir, path) = temp_db("hosted-ops");
        let store = Store::open_for_test(&path, &[9; 32]).unwrap();
        let table = Table::UiPages;
        let page = store
            .write(|w| {
                let page =
                    w.insert(table, json!({"slug":"original","workspaceId":"home"}).as_object().unwrap().clone())?;
                for i in 0..BATCH_SIZE {
                    w.patch(table, &page, json!({"editedAt":i}).as_object().unwrap().clone())?;
                }
                Ok(page)
            })
            .unwrap();
        drop(store);
        let store = Store::open(&path, &[9; 32]).unwrap();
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
        assert!(store.ops_since(before, 10_000).unwrap().0.is_empty());
        let page_before = store.read(|r| r.get(table, &page)).unwrap();
        let first = store.prune_legacy_ops_batch().unwrap();
        assert_eq!(first.deleted as i64, BATCH_SIZE);
        // Stop after one transaction and resume on the same workspace.
        drop(store);
        let store = Store::open(&path, &[9; 32]).unwrap();
        assert_eq!(store.prune_legacy_ops_batch().unwrap().deleted, 3);
        assert_eq!(store.prune_legacy_ops_batch().unwrap().deleted, 0);
        assert!(store.ops_since(0, 10_000).unwrap().0.is_empty());
        store
            .write(|w| {
                assert!(w.moved_in_already(&issue)?);
                assert!(w.tombstoned(&issue)?);
                assert!(w.get(issue_table, &issue)?.is_none());
                assert_eq!(w.get(table, &page)?, page_before);
                assert_eq!(w.created_field(table, &page, "slug")?, Some(Value::from("original")));
                assert_eq!(w.created_initial_field(table, &page, "icon")?, Some(None));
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
        let store = Store::open(&path, &[9; 32]).unwrap();
        assert!(store.records_legacy_ops());
        assert!(store.prune_legacy_ops_batch().is_err());
    }

    #[test]
    fn a_compact_store_reopens_above_its_last_committed_clock() {
        let (_dir, path) = temp_db("compact-clock");
        let key = [9; 32];
        let store = Store::open(&path, &key).unwrap();
        let future = Hlc { millis: 4_102_444_800_000, counter: 0, device: 0 };
        store.clock.lock().unwrap().observe(future);
        let written = store.write(|w| Ok(w.tick())).unwrap();
        assert!(written > future);
        drop(store);
        let store = Store::open(&path, &key).unwrap();
        let next = store.write(|w| Ok(w.tick())).unwrap();
        assert!(next > written);
        assert!(store.ops_since(0, 10).unwrap().0.is_empty());
    }
}
