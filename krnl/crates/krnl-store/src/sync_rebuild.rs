//! Replay eligible app-store history when verified cuts or fork decisions change.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::Result;
use krnl_core::parents::{sync_relations, SyncDependency};
use krnl_core::sync_types::{Change, RowOrigin, TypedRowId};
use krnl_core::Table;

use crate::ops::{v2_creation, V2Creation};
use crate::schema::Migration;
use crate::{sync_row_from_sql, Read, Write, SYNC_CAPTURE_MIGRATION};

pub(crate) const MIGRATION: Migration = Migration {
    name: "sync/003-row-repair-v2",
    sql: "create table sync_repair_audit_v2 (
              seq integer primary key autoincrement,
              batch_hash blob not null check (length(batch_hash) = 32),
              eligible integer not null check (eligible in (0, 1))
          );",
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BatchEligibilityV2 {
    Eligible,
    Excluded,
}

/// The row's eligible history, for dependency admission and projection repair.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncRowStateV2 {
    MissingCreation,
    Quarantined,
    Tombstoned(RowOrigin),
    Live(RowOrigin),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncRepairV2 {
    pub changed_rows: Vec<TypedRowId>,
    pub dirty_rows: Vec<TypedRowId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BatchRepairEntryV2 {
    pub sequence: i64,
    pub batch_hash: [u8; 32],
    pub eligibility: BatchEligibilityV2,
}

impl Read<'_> {
    /// A local audit sequence for committed changes of effective batch eligibility.
    pub fn repair_audit_v2(&self, after: i64, limit: u32) -> Result<Vec<BatchRepairEntryV2>> {
        if !self.has_v2_migration(&MIGRATION)? {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn().prepare_cached(
            "select seq, batch_hash, eligible from sync_repair_audit_v2 where seq > ?1 order by seq limit ?2",
        )?;
        let rows = stmt
            .query_map((after, limit), |r| {
                let eligibility =
                    if r.get::<_, bool>(2)? { BatchEligibilityV2::Eligible } else { BatchEligibilityV2::Excluded };
                Ok(BatchRepairEntryV2 { sequence: r.get(0)?, batch_hash: r.get(1)?, eligibility })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub fn sync_row_state_v2(&self, row: &TypedRowId) -> Result<SyncRowStateV2> {
        let history = self.eligible_operations_v2(row)?;
        Ok(match v2_creation(&history) {
            V2Creation::Missing => SyncRowStateV2::MissingCreation,
            V2Creation::Conflicting => SyncRowStateV2::Quarantined,
            V2Creation::Established { origin, .. } => {
                if history.iter().any(|entry| entry.origin == *origin && entry.operation.change == Change::Delete) {
                    SyncRowStateV2::Tombstoned(origin.clone())
                } else {
                    SyncRowStateV2::Live(origin.clone())
                }
            }
        })
    }
}

impl Write<'_> {
    /// Apply the current signed decisions for exact batch hashes. The caller resolves
    /// membership, cuts and forks before calling this method, including on replay.
    pub fn repair_sync_batches_v2(&self, decisions: &BTreeMap<[u8; 32], BatchEligibilityV2>) -> Result<SyncRepairV2> {
        if decisions.is_empty() {
            return Ok(SyncRepairV2::default());
        }
        self.sync_atomic(|| {
            self.install_v2_migration(&SYNC_CAPTURE_MIGRATION)?;
            self.install_v2_migration(&MIGRATION)?;
            let mut audit = self
                .conn()
                .prepare_cached("insert into sync_repair_audit_v2 (batch_hash, eligible) values (?1, ?2)")?;
            let mut exclude =
                self.conn().prepare_cached("insert or ignore into sync_excluded_batches_v2 values (?1)")?;
            let mut restore =
                self.conn().prepare_cached("delete from sync_excluded_batches_v2 where batch_hash = ?1")?;
            let mut affected = self.conn().prepare_cached(
                "select distinct j.tbl, j.id from sync_batch_ops_v2 b
                 join sync_journal_v2 j on j.op_id = b.op_id where b.batch_hash = ?1",
            )?;
            let mut rows = BTreeSet::new();
            for (hash, eligibility) in decisions {
                let changed = match eligibility {
                    BatchEligibilityV2::Eligible => restore.execute([hash])?,
                    BatchEligibilityV2::Excluded => exclude.execute([hash])?,
                };
                if changed > 0 {
                    audit.execute((hash, *eligibility == BatchEligibilityV2::Eligible))?;
                    let mut affected = affected.query([hash])?;
                    while let Some(row) = affected.next()? {
                        rows.insert(sync_row_from_sql(row.get(0)?, row.get(1)?)?);
                    }
                }
            }

            let mut changed_rows = Vec::new();
            let mut dirty_rows = BTreeSet::new();
            for row in &rows {
                if self.reconcile_sync_row_v2(row, &mut dirty_rows)? {
                    changed_rows.push(row.clone());
                } else {
                    // An absent parent can switch between a tombstone, a conflict and a wait.
                    dirty_rows.insert(row.clone());
                    dirty_rows.extend(self.sync_linked_rows_v2(row)?);
                }
            }
            self.reconcile_cut_dependents_v2(&rows, &mut changed_rows, &mut dirty_rows)?;
            self.mark_sync_dirty(&dirty_rows)?;
            Ok(SyncRepairV2 { changed_rows, dirty_rows: dirty_rows.into_iter().collect() })
        })
    }

    fn reconcile_cut_dependents_v2(
        &self,
        roots: &BTreeSet<TypedRowId>,
        changed: &mut Vec<TypedRowId>,
        dirty: &mut BTreeSet<TypedRowId>,
    ) -> Result<()> {
        let mut children = self.conn().prepare_cached(
            "select child_tbl, child_id from sync_parent_links_v2 where parent_tbl = ?1 and parent_id = ?2",
        )?;
        let mut pending = roots.clone();
        while let Some(parent) = pending.pop_first() {
            let dependents = children
                .query_map((parent.table().number(), parent.id()), |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<crate::rusqlite::Result<Vec<(u32, String)>>>()?;
            for (table, id) in dependents {
                let child = sync_row_from_sql(table, id)?;
                let present = self.get(child.table(), child.id())?.is_some();
                if !present {
                    // Its eligible operations still describe the child. Its dependency
                    // edges remain while it is hidden so this pass can retry on restoration.
                    let history = self.eligible_operations_v2(&child)?;
                    self.materialize_v2(&child, &history)?;
                }
                let Some(doc) = self.get(child.table(), child.id())? else { continue };
                let mut available = true;
                for (field, name) in krnl_core::parents::parents(child.table().name()) {
                    let Some(id) = doc.get(*field).and_then(serde_json::Value::as_str) else { continue };
                    let Some(table) = Table::ALL.into_iter().find(|table| table.name() == *name) else { continue };
                    if sync_relations(child.table())
                        .iter()
                        .any(|relation| relation.field == *field && relation.dependency == SyncDependency::Placeholder)
                    {
                        continue;
                    }
                    let parent = self.get(table, id)?;
                    if parent.is_none_or(|parent| {
                        doc.get("workspaceId").zip(parent.get("workspaceId")).is_some_and(|(a, b)| a != b)
                    }) {
                        available = false;
                        break;
                    }
                }
                if !available {
                    self.materialize_v2(&child, &[])?;
                }
                if present != available {
                    changed.push(child.clone());
                    dirty.insert(child.clone());
                    pending.insert(child);
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use krnl_core::access::Viewer;
    use krnl_core::sync_types::{
        BatchProvenance, Feature, Field, Operation, Place, Placement, RowMutation, Scope, TransactionId, WriteKind,
    };
    use krnl_core::{new_id, Hlc, Table};
    use serde_json::{json, Value};

    use super::*;
    use crate::{temp_db, Doc, Index, Order, SearchIndex, Store};

    fn row(table: Table) -> TypedRowId {
        TypedRowId::new(table, new_id(table)).unwrap()
    }

    fn set(field: &str, value: Value) -> Change {
        Change::Set { field: Field::Column(field.into()), value }
    }

    fn user(millis: u64, change: Change) -> Operation {
        Operation { hlc: Hlc { millis, counter: 0, device: 8 }, kind: WriteKind::User, change }
    }

    fn create(row: &TypedRowId, workspace: &TypedRowId, name: &str, parent: Option<&TypedRowId>) -> RowMutation {
        let transaction = TransactionId([1; 16]);
        let mut operations = vec![
            user(1, set("_creationTime", json!(12))),
            user(1, set("workspaceId", json!(workspace.id()))),
            user(1, set("title", json!(name))),
        ];
        if let Some(parent) = parent {
            operations.push(user(1, set("parentId", json!(parent.id()))));
        }
        RowMutation {
            transaction,
            row: row.clone(),
            origin: RowOrigin::Created { device: [1; 32], transaction },
            placement: Placement { before: None, after: None },
            operations,
        }
    }

    fn edit(create: &RowMutation, stamp: u8, changes: Vec<Change>) -> RowMutation {
        RowMutation {
            transaction: TransactionId([stamp; 16]),
            operations: changes.into_iter().map(|change| user(stamp.into(), change)).collect(),
            ..create.clone()
        }
    }

    fn batch(workspace: &TypedRowId, seq: u64, hash: u8) -> BatchProvenance {
        BatchProvenance {
            scope: Scope { workspace: workspace.clone(), place: Place::Workspace, feature: Feature::Docs, epoch: 1 },
            author: [1; 32],
            sequence: seq,
            batch_hash: [hash; 32],
        }
    }

    fn doc(store: &Store, row: &TypedRowId) -> Option<Doc> {
        store.read(|r| r.get(row.table(), row.id())).unwrap()
    }

    fn children(store: &Store, parent: &TypedRowId) -> Vec<Value> {
        let range = Index::get(Table::Docs, "by_parentId").unwrap().eq("parentId", parent.id());
        store
            .read(|r| {
                let viewer = Viewer { user_id: "test".into(), memberships: Default::default() };
                let rows = r.walk(&range, Order::Asc, None)?.visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 20);
                Ok(rows.into_iter().map(|doc| doc.get()["_id"].clone()).collect())
            })
            .unwrap()
    }

    fn search(store: &Store, workspace: &TypedRowId, word: &str) -> Vec<Value> {
        let query = SearchIndex::get(Table::Docs, "search_title")
            .unwrap()
            .search("title", word)
            .eq("workspaceId", workspace.id());
        store
            .read(|r| {
                let viewer = Viewer { user_id: "test".into(), memberships: Default::default() };
                let rows = r.search(&query)?.visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 20);
                Ok(rows.into_iter().map(|doc| doc.get()["_id"].clone()).collect())
            })
            .unwrap()
    }

    #[test]
    fn late_cut_matches_removal_first_replay_and_repairs_indexes_after_restart() {
        let workspace = row(Table::Workspaces);
        let parent = row(Table::Docs);
        let alternate = row(Table::Docs);
        let child = row(Table::Docs);
        let invalid = row(Table::Docs);
        let parent_create = create(&parent, &workspace, "Original", None);
        let child_create = create(&child, &workspace, "Child", Some(&parent));
        let initial = [parent_create.clone(), child_create.clone(), create(&alternate, &workspace, "Alternate", None)];
        let shared = user(5, set("retained", json!("from either branch")));
        let mut losing_parent =
            edit(&parent_create, 7, vec![set("title", json!("Transient")), set("revoked", json!(true))]);
        losing_parent.operations.push(shared.clone());
        let stale = [
            losing_parent,
            edit(&child_create, 7, vec![set("parentId", json!(alternate.id()))]),
            create(&invalid, &workspace, "Invalid", None),
        ];
        let mut surviving = edit(&parent_create, 6, vec![set("title", json!("Canonical"))]);
        surviving.operations.push(shared);
        let tombstone = edit(&parent_create, 8, vec![Change::Delete]);
        let cut = BTreeMap::from([([7; 32], BatchEligibilityV2::Excluded), ([8; 32], BatchEligibilityV2::Excluded)]);

        let key = [2; 32];
        let path = temp_db("sync-repair-late");
        let late = Store::open(&path, &key).unwrap();
        let early = Store::open(&temp_db("sync-repair-early"), &key).unwrap();
        for store in [&late, &early] {
            store
                .write(|w| {
                    w.apply_batch_v2(&batch(&workspace, 1, 1), &initial)?;
                    w.enable_sync_capture_v2([2; 32])?;
                    w.patch(
                        parent.table(),
                        parent.id(),
                        json!({"description":"local edit"}).as_object().unwrap().clone(),
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        early
            .write(|w| {
                assert_eq!(w.repair_sync_batches_v2(&cut)?, SyncRepairV2::default());
                Ok(())
            })
            .unwrap();
        for store in [&late, &early] {
            store
                .write(|w| {
                    w.apply_batch_v2(&batch(&workspace, 2, 6), std::slice::from_ref(&surviving))?;
                    w.apply_batch_v2(&batch(&workspace, 2, 7), &stale)?;
                    w.apply_batch_v2(&batch(&workspace, 3, 8), std::slice::from_ref(&tombstone))?;
                    for (generation, _) in w.pending_sync_dirty_v2(50)? {
                        w.acknowledge_sync_dirty_v2(generation)?;
                    }
                    Ok(())
                })
                .unwrap();
        }
        let pre_cut_state = SyncRowStateV2::Tombstoned(parent_create.origin.clone());
        assert_eq!(late.read(|r| r.sync_row_state_v2(&parent)).unwrap(), pre_cut_state);
        assert_eq!(children(&late, &alternate), [json!(child.id())]);
        assert_eq!(search(&late, &workspace, "invalid"), [json!(invalid.id())]);

        let attempted: Result<()> = late.write(|w| {
            assert!(w.repair_sync_batches_v2(&cut)?.changed_rows.contains(&parent));
            anyhow::bail!("simulate interruption before the repair commit");
        });
        assert!(attempted.is_err());
        drop(late);
        let late = Store::open(&path, &key).unwrap();
        assert_eq!(late.read(|r| r.sync_row_state_v2(&parent)).unwrap(), pre_cut_state);
        assert!(late.read(|r| r.pending_sync_dirty_v2(50)).unwrap().is_empty());
        assert!(late.read(|r| r.repair_audit_v2(0, 50)).unwrap().is_empty());

        let (report, writes) = late.write_tracked(|w| w.repair_sync_batches_v2(&cut)).unwrap();
        assert!(!writes.is_empty());
        for expected in [&parent, &child, &alternate, &invalid] {
            assert!(report.dirty_rows.contains(expected));
        }
        for compared in [&parent, &child, &alternate, &invalid] {
            assert_eq!(doc(&late, compared), doc(&early, compared));
        }
        let restored = doc(&late, &parent).unwrap();
        assert_eq!(restored["description"], "local edit");
        assert_eq!(restored["retained"], "from either branch");
        assert!(restored.get("revoked").is_none());
        assert_eq!(children(&late, &parent), children(&early, &parent));
        assert_eq!(children(&late, &parent), [json!(child.id())]);
        assert!(children(&late, &alternate).is_empty());
        assert_eq!(search(&late, &workspace, "canonical"), search(&early, &workspace, "canonical"));
        assert_eq!(search(&late, &workspace, "canonical"), [json!(parent.id())]);
        assert!(search(&late, &workspace, "invalid").is_empty());
        assert!(search(&late, &workspace, "transient").is_empty());

        drop(late);
        let late = Store::open(&path, &key).unwrap();
        let dirty = late.read(|r| r.pending_sync_dirty_v2(50)).unwrap();
        let excluded = late.read(|r| r.repair_audit_v2(0, 50)).unwrap();
        assert_eq!(excluded.len(), 2);
        assert!(excluded.iter().all(|e| e.eligibility == BatchEligibilityV2::Excluded));
        let (again, writes) = late.write_tracked(|w| w.repair_sync_batches_v2(&cut)).unwrap();
        assert_eq!(again, SyncRepairV2::default());
        assert!(writes.is_empty());
        assert_eq!(late.read(|r| r.pending_sync_dirty_v2(50)).unwrap(), dirty);
        let reversal = cut.keys().map(|hash| (*hash, BatchEligibilityV2::Eligible)).collect();
        late.write(|w| w.repair_sync_batches_v2(&reversal)).unwrap();
        let restored = late.read(|r| r.repair_audit_v2(excluded[1].sequence, 50)).unwrap();
        assert_eq!(restored.len(), 2);
        assert!(restored.iter().all(|e| e.eligibility == BatchEligibilityV2::Eligible));
        assert_eq!(late.read(|r| r.sync_row_state_v2(&parent)).unwrap(), pre_cut_state);
        assert_eq!(children(&late, &alternate), [json!(child.id())]);
        assert_eq!(search(&late, &workspace, "invalid"), [json!(invalid.id())]);
    }

    #[test]
    fn an_independent_child_is_hidden_when_its_parent_batch_is_cut() {
        let late = Store::open(&temp_db("sync-repair-dependent-late"), &[1; 32]).unwrap();
        let early = Store::open(&temp_db("sync-repair-dependent-early"), &[2; 32]).unwrap();
        let workspace = row(Table::Workspaces);
        let parent = row(Table::Docs);
        let child = row(Table::Docs);
        let parent_create = create(&parent, &workspace, "Parent", None);
        let child_create = create(&child, &workspace, "Independent child", Some(&parent));
        let parent_batch = batch(&workspace, 1, 91);
        let child_batch = BatchProvenance { author: [42; 32], ..batch(&workspace, 1, 92) };
        late.write(|w| {
            w.apply_batch_v2(&parent_batch, &[parent_create])?;
            w.apply_batch_v2(&child_batch, &[child_create])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(children(&late, &parent), [json!(child.id())]);
        assert!(doc(&late, &child).is_some());
        let cut = BTreeMap::from([(parent_batch.batch_hash, BatchEligibilityV2::Excluded)]);
        for store in [&late, &early] {
            store.write(|w| w.repair_sync_batches_v2(&cut)).unwrap();
            assert!(doc(store, &parent).is_none());
            assert!(doc(store, &child).is_none());
            assert!(children(store, &parent).is_empty());
        }
        late.write(|w| {
            w.repair_sync_batches_v2(&BTreeMap::from([(parent_batch.batch_hash, BatchEligibilityV2::Eligible)]))
        })
        .unwrap();
        assert!(doc(&late, &parent).is_some());
        assert_eq!(children(&late, &parent), [json!(child.id())]);
    }

    #[test]
    fn cutting_one_creation_keeps_the_other_origins_deferred_tombstone() {
        let workspace = row(Table::Workspaces);
        let shared = row(Table::Docs);
        let first = create(&shared, &workspace, "First", None);
        let mut second = create(&shared, &workspace, "Second", None);
        second.transaction = TransactionId([2; 16]);
        second.origin = RowOrigin::Created { device: [2; 32], transaction: second.transaction };
        let tombstone = edit(&second, 3, vec![Change::Delete]);
        for reversed in [false, true] {
            let store = Store::open(&temp_db("sync-repair-origin"), &[2; 32]).unwrap();
            let mut tail = [(2, &second), (3, &tombstone)];
            if reversed {
                tail.reverse();
            }
            store
                .write(|w| {
                    w.apply_batch_v2(&batch(&workspace, 1, 1), std::slice::from_ref(&first))?;
                    for (sequence, mutation) in tail {
                        w.apply_batch_v2(
                            &batch(&workspace, sequence.into(), sequence),
                            std::slice::from_ref(mutation),
                        )?;
                    }
                    assert_eq!(w.sync_row_state_v2(&shared)?, SyncRowStateV2::Quarantined);
                    w.repair_sync_batches_v2(&BTreeMap::from([([1; 32], BatchEligibilityV2::Excluded)]))?;
                    assert_eq!(w.sync_row_state_v2(&shared)?, SyncRowStateV2::Tombstoned(second.origin.clone()));
                    assert!(w.get(Table::Docs, shared.id())?.is_none());
                    w.repair_sync_batches_v2(&BTreeMap::from([([3; 32], BatchEligibilityV2::Excluded)]))?;
                    assert_eq!(w.sync_row_state_v2(&shared)?, SyncRowStateV2::Live(second.origin.clone()));
                    assert_eq!(w.get(Table::Docs, shared.id())?.unwrap()["title"], "Second");
                    Ok(())
                })
                .unwrap();
        }
    }
    #[test]
    fn excluded_import_creation_allows_kept_promotion_but_an_eligible_tombstone_blocks_it() {
        use krnl_core::sync_types::ImportOrigin;

        let workspace = row(Table::Workspaces);
        let kept = row(Table::Issues);
        let origin = ImportOrigin { archive_sha256: [9; 32], importer_plan: 1 };
        let peer = Store::open(&temp_db("repair-promoted-peer"), &[2; 32]).unwrap();
        let target = Store::open(&temp_db("repair-promoted-target"), &[2; 32]).unwrap();
        let clean = Store::open(&temp_db("repair-promoted-clean"), &[2; 32]).unwrap();
        let promote = |w: &Write| {
            w.insert_moved_with_origin(
                kept.table(),
                kept.id(),
                42.0,
                json!({"workspaceId": workspace.id(), "title": "Kept copy"}).as_object().unwrap().clone(),
                origin.clone(),
            )
        };
        for store in [&peer, &target, &clean] {
            store.write(|w| w.enable_sync_capture_v2([2; 32])).unwrap();
        }
        peer.write(promote).unwrap();
        let contribution =
            peer.read(|r| Ok(r.sync_outbox_v2(0, 1)?.into_values().next().unwrap().remove(0).mutation)).unwrap();
        let batch = BatchProvenance {
            scope: Scope { workspace: workspace.clone(), place: Place::Workspace, feature: Feature::Issues, epoch: 1 },
            author: [2; 32],
            sequence: 1,
            batch_hash: [1; 32],
        };
        let tombstone_batch = BatchProvenance { sequence: 2, batch_hash: [2; 32], ..batch.clone() };
        let tombstone = edit(&contribution, 2, vec![Change::Delete]);
        target
            .write(|w| {
                w.apply_batch_v2(&batch, &[contribution])?;
                w.apply_batch_v2(&tombstone_batch, &[tombstone])?;
                w.repair_sync_batches_v2(&BTreeMap::from([(batch.batch_hash, BatchEligibilityV2::Excluded)]))?;
                assert_eq!(w.sync_row_state_v2(&kept)?, SyncRowStateV2::MissingCreation);
                assert!(w.moved_in_already(kept.id())?);
                assert!(promote(w).is_err());
                w.repair_sync_batches_v2(&BTreeMap::from([(
                    tombstone_batch.batch_hash,
                    BatchEligibilityV2::Excluded,
                )]))?;
                assert!(!w.moved_in_already(kept.id())?);
                promote(w)?;
                Ok(())
            })
            .unwrap();
        clean.write(promote).unwrap();
        let shown = |store: &Store| store.read(|r| r.get(kept.table(), kept.id())).unwrap();
        assert_eq!(shown(&target), shown(&clean));
        target
            .write(|w| {
                w.delete(kept.table(), kept.id())?;
                assert!(w.moved_in_already(kept.id())?);
                assert!(promote(w).is_err());
                assert_eq!(
                    w.sync_row_state_v2(&kept)?,
                    SyncRowStateV2::Tombstoned(RowOrigin::Imported(origin.clone()))
                );
                Ok(())
            })
            .unwrap();
    }
}
