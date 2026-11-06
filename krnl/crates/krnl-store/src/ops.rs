//! The change log: every field this device set, with the hybrid logical clock reading it was set
//! at. Sync sends a device's new changes to the others (sealed with the scope's key, so the relay
//! cannot read them), and each device applies what it receives: for each field, the change with the
//! newest clock wins, wherever and in whatever order the changes arrive. Two devices that have seen
//! the same changes hold the same rows.
//!
//! A deleted row leaves a tombstone, a change to its `_deleted` field. Remove wins: wherever the
//! tombstone falls among the row's changes, the row is gone, and a change that arrives after it never
//! brings the row back.

use anyhow::{Context, Result};
use krnl_core::{Hlc, Table};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{track, Store, Write};

/// The field a tombstone sets. Rows cannot have a field starting with `_`, so no change collides with it.
pub const TOMBSTONE: &str = "_deleted";

/// One field set (or removed, when `value` is None) on one row.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Op {
    pub hlc: String,
    pub table: u32,
    pub id: String,
    pub field: String,
    pub value: Option<Value>,
}

impl Op {
    /// Whether this change deleted the row.
    pub fn is_tombstone(&self) -> bool {
        self.field == TOMBSTONE
    }
}

impl<'c> Write<'c> {
    pub(crate) fn log(&self, hlc: &Hlc, table: Table, id: &str, field: &str, value: Option<&Value>) -> Result<()> {
        // A local table's rows are this device's own (`Table::is_local`): nothing to send.
        if table.is_local() {
            return Ok(());
        }
        self.conn
            .prepare_cached("insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, ?4, ?5)")?
            .execute(rusqlite::params![hlc.encode(), table.number(), id, field, value.map(|v| v.to_string())])?;
        Ok(())
    }

    /// Apply changes from another device. Returns how many changed a row here.
    pub fn apply(&self, ops: &[Op]) -> Result<usize> {
        let mut changed = 0;
        for op in ops {
            let hlc = Hlc::decode(&op.hlc).context("a change with a bad clock reading")?;
            self.store.clock.lock().unwrap().observe(hlc);
            // A change to a local table never comes from another device; one that claims to is dropped.
            let Some(table) = Table::from_number(op.table).filter(|t| !t.is_local()) else { continue };
            // Already here (sent twice, or came back by another path).
            let seen: Option<i64> = self
                .conn
                .prepare_cached("select 1 from ops where hlc = ?1")?
                .query_row([&op.hlc], |r| r.get(0))
                .optional()?;
            if seen.is_some() {
                continue;
            }
            let gone: Option<i64> = self
                .conn
                .prepare_cached("select 1 from ops where id = ?1 and field = ?2 limit 1")?
                .query_row([&op.id, TOMBSTONE], |r| r.get(0))
                .optional()?;
            let newest: Option<String> = self
                .conn
                .prepare_cached("select max(hlc) from ops where id = ?1 and field = ?2")?
                .query_row([&op.id, &op.field], |r| r.get(0))?;
            // Kept even when it changes nothing here, so it is not applied twice and sync passes it on.
            self.log(&hlc, table, &op.id, &op.field, op.value.as_ref())?;
            if gone.is_some() {
                continue;
            }
            if op.is_tombstone() {
                if self.remove_row(table, &op.id)?.is_some() {
                    changed += 1;
                }
                continue;
            }
            if newest.is_some_and(|n| n > op.hlc) {
                continue;
            }
            self.set_field(table, &op.id, &op.field, op.value.as_ref())?;
            changed += 1;
        }
        Ok(changed)
    }

    fn set_field(&self, table: Table, id: &str, field: &str, value: Option<&Value>) -> Result<()> {
        let before = self.read_untracked(table, id)?;
        if field == "_creationTime" {
            let created = value.and_then(Value::as_f64).unwrap_or(0.0);
            self.conn
                .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, '{{}}') on conflict (id) do update set created = ?2", table.name()))?
                .execute(rusqlite::params![id, created])?;
        } else {
            let mut body: serde_json::Map<String, Value> = match &before {
                Some(d) => d.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), v.clone())).collect(),
                None => Default::default(),
            };
            match value {
                Some(v) => body.insert(field.to_owned(), v.clone()),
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

impl Store {
    /// This device's changes after `seq` in its log, oldest first, and the last seq returned.
    pub fn ops_since(&self, seq: i64, limit: usize) -> Result<(Vec<Op>, i64)> {
        self.read(|r| {
            let mut stmt = r.conn().prepare_cached(
                "select seq, hlc, tbl, id, field, value from ops where seq > ?1 order by seq limit ?2",
            )?;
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
                            value: value.and_then(|v| serde_json::from_str(&v).ok()),
                        },
                    ))
                })?
                .map(|r| {
                    r.map(|(s, op)| {
                        last = s;
                        op
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((ops, last))
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::{temp_db, Op, Store};
    use krnl_core::Table;
    use serde_json::{json, Value};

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
        let a = Store::open(&temp_db("sync-a"), &[5u8; 32]).unwrap();
        let b = Store::open(&temp_db("sync-b"), &[6u8; 32]).unwrap();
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
                let a = Store::open(&temp_db("delete-a"), &[5u8; 32]).unwrap();
                let b = Store::open(&temp_db("delete-b"), &[6u8; 32]).unwrap();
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
        let a = Store::open(&temp_db("tomb-a"), &[5u8; 32]).unwrap();
        let id = a.write(|w| w.insert(Table::Issues, obj(json!({"title": "Ship it", "status": "todo"})))).unwrap();
        a.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it on Friday"})))).unwrap();
        a.write(|w| w.delete(Table::Issues, &id)).unwrap();
        let (ops, _) = a.ops_since(0, 1000).unwrap();
        let (tombs, rest): (Vec<Op>, Vec<Op>) = ops.into_iter().partition(Op::is_tombstone);
        assert_eq!(tombs.len(), 1);

        let late = Store::open(&temp_db("tomb-late"), &[6u8; 32]).unwrap();
        assert_eq!(late.write(|w| w.apply(&rest)).unwrap(), rest.len());
        assert_eq!(late.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["title"], "Ship it on Friday");
        assert_eq!(late.write(|w| w.apply(&tombs)).unwrap(), 1);
        assert_eq!(late.read(|r| r.get(Table::Issues, &id)).unwrap(), None);

        let early = Store::open(&temp_db("tomb-early"), &[7u8; 32]).unwrap();
        early.write(|w| w.apply(&tombs)).unwrap();
        assert_eq!(early.write(|w| w.apply(&rest)).unwrap(), 0);
        assert_eq!(early.read(|r| r.get(Table::Issues, &id)).unwrap(), None);
        // Sync passes the tombstone and the changes it beat on, so a third device ends the same.
        let third = Store::open(&temp_db("tomb-third"), &[8u8; 32]).unwrap();
        sync(&early, &third);
        assert_eq!(third.read(|r| r.get(Table::Issues, &id)).unwrap(), None);
        assert_eq!(third.ops_since(0, 1000).unwrap().0.len(), rest.len() + 1);
    }
}
