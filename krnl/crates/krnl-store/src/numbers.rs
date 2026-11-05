//! Issue numbers without a central counter. Each device claims a block of numbers per project and
//! hands them out in order, so a device offline can still say LAU-42 and mean one issue. A device
//! that has used up its block claims the next free one, after the highest block it knows of.
//!
//! Two devices that were both offline can claim the same block. Sync settles it: the claim with the
//! older clock reading keeps the block, and the other device renumbers the issues it numbered from
//! it into a fresh block, keeping their old keys as aliases so links still resolve (see the
//! architecture doc; the renumbering is not in this slice, which has one device).
//!
//! A project can also arrive with numbers already used and no blocks here (an import, or sync from a
//! device whose blocks have not arrived yet). Its `nextIssueNumber` and its highest issue number are a
//! floor: no number at or below one in use is handed out again.

use anyhow::Result;
use krnl_core::Table;
use rusqlite::OptionalExtension;
use serde_json::Value;

use crate::Write;

/// How many numbers a device claims at a time. One device alone numbers 1, 2, 3 with no gaps.
pub const BLOCK: i64 = 64;

impl<'c> Write<'c> {
    /// The next issue number this device may give in `project`.
    pub fn next_issue_number(&self, project: &str) -> Result<i64> {
        let device = self.store.device.clone();
        let floor = self.number_floor(project)?;
        loop {
            let open: Option<(i64, i64, i64)> = self
                .conn
                .prepare_cached("select first, last, used from number_blocks where project = ?1 and device = ?2 and used < last - first + 1 order by first limit 1")?
                .query_row([project, &device], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()?;
            let (first, used) = match open {
                // Numbers of the block below the floor are skipped; a block wholly below it is used up.
                Some((first, last, used)) if first + used < floor => {
                    let skip_to = (floor - first).min(last - first + 1);
                    self.conn
                        .prepare_cached("update number_blocks set used = ?3 where project = ?1 and first = ?2")?
                        .execute(rusqlite::params![project, first, skip_to])?;
                    continue;
                }
                Some((first, _, used)) => (first, used),
                None => {
                    let top: Option<i64> = self
                        .conn
                        .prepare_cached("select max(last) from number_blocks where project = ?1")?
                        .query_row([project], |r| r.get(0))?;
                    let first = (top.unwrap_or(0) + 1).max(floor);
                    let hlc = self.tick().encode();
                    self.conn
                        .prepare_cached("insert into number_blocks (project, first, last, device, used, hlc) values (?1, ?2, ?3, ?4, 0, ?5)")?
                        .execute(rusqlite::params![project, first, first + BLOCK - 1, device, hlc])?;
                    (first, 0)
                }
            };
            self.conn
                .prepare_cached("update number_blocks set used = used + 1 where project = ?1 and first = ?2")?
                .execute(rusqlite::params![project, first])?;
            return Ok(first + used);
        }
    }

    /// The lowest number `project` may still give: past its `nextIssueNumber` and its issues' numbers.
    fn number_floor(&self, project: &str) -> Result<i64> {
        let next = self
            .read_untracked(Table::Projects, project)?
            .and_then(|p| p.get("nextIssueNumber").and_then(Value::as_f64))
            .unwrap_or(1.0);
        let highest: Option<f64> = self
            .conn
            .prepare_cached("select max(doc ->> '$.number') from issues where doc ->> '$.projectId' = ?1")?
            .query_row([project], |r| r.get(0))?;
        Ok((next.ceil() as i64).max(highest.map_or(0, |h| h.floor() as i64) + 1).max(1))
    }
}

#[cfg(test)]
mod tests {
    use crate::{temp_db, Store};
    use krnl_core::Table;
    use serde_json::{json, Value};

    fn obj(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    /// A project imported or synced with issues 1 to 7 and nextIssueNumber 8, and no blocks here.
    #[test]
    fn numbers_continue_after_the_ones_a_project_used() {
        let store = Store::open(&temp_db("numbers-floor"), &[9u8; 32]).unwrap();
        let project = store
            .write(|w| {
                let p = w.insert(Table::Projects, obj(json!({"key": "LAU", "nextIssueNumber": 8})))?;
                for n in 1..=7 {
                    w.insert(Table::Issues, obj(json!({"projectId": p, "number": n, "title": format!("Issue {n}")})))?;
                }
                Ok(p)
            })
            .unwrap();
        let got: Vec<i64> = store.write(|w| (0..3).map(|_| w.next_issue_number(&project)).collect()).unwrap();
        assert_eq!(got, vec![8, 9, 10]);

        // Sync then says numbers up to 99 were used elsewhere: this device's block (8 to 71) is skipped
        // past, so it gives 100 next and never 11.
        store.write(|w| w.patch(Table::Projects, &project, obj(json!({"nextIssueNumber": 100})))).unwrap();
        let got: Vec<i64> = store.write(|w| (0..2).map(|_| w.next_issue_number(&project)).collect()).unwrap();
        assert_eq!(got, vec![100, 101]);

        // An issue numbered past the project's counter (its patch has not arrived yet) is a floor too.
        store
            .write(|w| {
                w.insert(
                    Table::Issues,
                    obj(json!({"projectId": project, "number": 140, "title": "From another device"})),
                )
            })
            .unwrap();
        assert_eq!(store.write(|w| w.next_issue_number(&project)).unwrap(), 141);
    }

    #[test]
    fn one_device_numbers_without_gaps() {
        let store = Store::open(&temp_db("numbers"), &[9u8; 32]).unwrap();
        let got: Vec<i64> = store.write(|w| (0..130).map(|_| w.next_issue_number("p")).collect()).unwrap();
        assert_eq!(got, (1..=130).collect::<Vec<_>>());
        let other: i64 = store.write(|w| w.next_issue_number("q")).unwrap();
        assert_eq!(other, 1);
    }
}
