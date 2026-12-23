//! Which rows are being deleted for good: the roots of the unfinished rows of `deletions`. Nearly always none, and
//! every read of many rows asks it of each one.

use std::collections::{BTreeMap, HashSet};

use anyhow::Result;
use serde_json::Value;

use crate::{Doc, Read, Scopes};

/// What a read of `Read::being_deleted` listens to, at its workspace: which rows are being deleted has changed. The
/// rows of `deletions` change with every batch a purge removes, which tells no reader anything new.
const UNDER_WAY: &str = "deletionsUnderWay";

/// Finished deletions are kept for good, so this never walks past the unfinished ones.
const ROOTS: &str = "select ix_rootId_v from deletions indexed by deletions_by_finishedAt_and_retryAt
    where ix_finishedAt_t = 0 and ix_rootId_t = 4";

impl Read<'_> {
    /// Whether the row `id` of `workspace` is being deleted for good, from one answer kept for the length of this
    /// snapshot. None in a write, where nothing may be kept: a deletion it starts must close the row to the rest of it.
    pub fn being_deleted(&self, workspace: &str, id: &str) -> Result<Option<bool>> {
        let Some(kept) = &self.under_way else { return Ok(None) };
        self.reads.borrow_mut().add(format!("ws:{workspace}"), UNDER_WAY);
        if let Some(roots) = kept.get() {
            return Ok(Some(roots.contains(id)));
        }
        let roots = self
            .conn
            .prepare_cached(ROOTS)?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<HashSet<String>>>()?;
        Ok(Some(kept.get_or_init(|| roots).contains(id)))
    }
}

/// The deletions a write has touched, each with the workspace it was under way in before the write and is now.
#[derive(Default)]
pub(crate) struct Touched(BTreeMap<String, [Option<String>; 2]>);

impl Touched {
    pub(crate) fn note(&mut self, before: Option<&Doc>, after: Option<&Doc>) {
        let text = |d: &Doc, field: &str| d.get(field).and_then(Value::as_str).map(str::to_owned);
        let under_way =
            |d: Option<&Doc>| d.filter(|d| !d.contains_key("finishedAt")).and_then(|d| text(d, "workspaceId"));
        let Some(id) = after.or(before).and_then(|d| text(d, "_id")) else { return };
        self.0.entry(id).or_insert_with(|| [under_way(before), None])[1] = under_way(after);
    }

    /// Tell the readers of `being_deleted` where a deletion started or ended. One that did both in this write was
    /// never seen under way, so nobody is told.
    pub(crate) fn announce(&self, writes: &mut Scopes) {
        for [before, after] in self.0.values().filter(|[before, after]| before != after) {
            for workspace in [before, after].into_iter().flatten() {
                writes.add(format!("ws:{workspace}"), UNDER_WAY);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use krnl_core::{new_id, Table};
    use serde_json::json;

    use super::*;
    use crate::test_support::full_scans;
    use crate::{temp_db, Store, Write};

    fn store(name: &str) -> (crate::test_support::TempDir, Store, String) {
        let (dir, path) = temp_db(name);
        (dir, Store::open_for_test(&path, &[6; 32]).unwrap(), new_id(Table::Workspaces))
    }

    fn doc(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    fn start(w: &Write, ws: &str, root: &str) -> Result<String> {
        w.insert(Table::Deletions, doc(json!({ "workspaceId": ws, "kind": "issue", "rootId": root, "rows": 0 })))
    }

    fn finish(w: &Write, log: &str) -> Result<()> {
        w.patch(Table::Deletions, log, doc(json!({ "finishedAt": 1.0, "retryAt": null }))).map(|_| ())
    }

    #[test]
    fn a_window_hears_a_deletion_start_and_end_and_nothing_between() {
        let (_dir, store, ws) = store("deletions-heard");
        let root = new_id(Table::Issues);
        let going = || store.read_tracked(|r| r.being_deleted(&ws, &root)).unwrap();
        let (before, reads) = going();
        assert_eq!(before, Some(false));
        let heard = |writes: &Scopes| {
            reads.0.iter().any(|(s, tables)| writes.0.get(s).is_some_and(|t| t.intersection(tables).next().is_some()))
        };

        let (log, writes) = store.write_tracked(|w| start(w, &ws, &root)).unwrap();
        assert!(heard(&writes));
        assert_eq!(going().0, Some(true));
        // A batch adds to its log row.
        let batch = |w: &Write| w.patch(Table::Deletions, &log, doc(json!({ "rows": 500, "retryAt": 9.0 })));
        assert!(!heard(&store.write_tracked(batch).unwrap().1));
        assert!(heard(&store.write_tracked(|w| finish(w, &log)).unwrap().1));
        assert_eq!(going().0, Some(false));

        // Most things go in one write. Nobody ever saw such a deletion under way.
        let (_, writes) = store.write_tracked(|w| finish(w, &start(w, &ws, &root)?)).unwrap();
        assert!(!heard(&writes));
        // A log row that goes with its workspace ends its deletion too.
        let log = store.write(|w| start(w, &ws, &root)).unwrap();
        assert!(heard(&store.write_tracked(|w| w.delete(Table::Deletions, &log)).unwrap().1));
    }

    #[test]
    fn a_write_is_told_nothing_kept() {
        let (_dir, store, ws) = store("deletions-write");
        let root = new_id(Table::Issues);
        assert_eq!(store.write(|w| w.being_deleted(&ws, &root)).unwrap(), None);
    }

    #[test]
    fn finished_deletions_are_not_read() {
        let (_dir, store, ws) = store("deletions-finished");
        store
            .write(|w| {
                for _ in 0..3 {
                    finish(w, &start(w, &ws, &new_id(Table::Issues))?)?;
                }
                Ok(())
            })
            .unwrap();
        let ask = |r: &Read| r.being_deleted(&ws, "none").map(|_| ());
        assert_eq!(full_scans(&store, ask).unwrap(), [""; 0]);
        let plan: String =
            store.read(|r| Ok(r.conn().query_row(&format!("explain query plan {ROOTS}"), [], |r| r.get(3))?)).unwrap();
        assert!(plan.starts_with("SEARCH deletions USING INDEX deletions_by_finishedAt_and_retryAt"), "{plan}");
    }
}
