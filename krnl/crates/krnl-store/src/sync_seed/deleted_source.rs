//! Keep pre-enrollment deletions on the source without publishing their identities.

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{ImportOrigin, TypedRowId};

use crate::import_provenance::source_seed_origin;
use crate::{Doc, Read, Write};

impl Read<'_> {
    /// An inventoried source row must have a live image or a verified local tombstone.
    pub fn baseline_source_document_v2(&self, row: &TypedRowId) -> Result<Option<Doc>> {
        let doc = self.get(row.table(), row.id())?;
        ensure!(
            doc.is_some() || self.has_legacy_tombstone_v2(row)?,
            "baseline has no live image or local tombstone for {} {}",
            row.table().name(),
            row.id()
        );
        Ok(doc)
    }
}

impl Write<'_> {
    /// Seed the source's deletion journal without guessing a deleted row's scope.
    /// Production admission requires an empty replica, so only live images are sent to it.
    pub fn scoped_baseline_source_document_v2(
        &self,
        row: &TypedRowId,
        import: Option<&ImportOrigin>,
    ) -> Result<Option<Doc>> {
        let doc = self.baseline_source_document_v2(row)?;
        if doc.is_none() {
            let origin = source_seed_origin(self, row, import)?;
            let seed = self.baseline_row_v2(row.clone(), origin, |_| true)?.context("missing source tombstone")?;
            self.seed_scoped_source_row_v2(&seed)?;
        }
        Ok(doc)
    }
}

#[cfg(test)]
mod tests {
    use krnl_core::sync_types::RowOrigin;
    use krnl_core::{new_id, Table};
    use serde_json::json;

    use super::*;
    use crate::import_provenance::{record_archive, record_row};
    use crate::sync_rebuild::SyncRowStateV2;
    use crate::sync_seed::tests::test_hash;
    use crate::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineTargetV2};
    use crate::Store;

    #[test]
    fn sync_seed_retains_deleted_source_rows_without_exporting_them() {
        let path = std::env::temp_dir().join(new_id(Table::Workspaces));
        let source = Store::open(&path.with_extension("source.db"), &[71; 32]).unwrap();
        let replica = Store::open(&path.with_extension("replica.db"), &[72; 32]).unwrap();
        let import = ImportOrigin { archive_sha256: [73; 32], importer_plan: 2 };
        let (workspace, deleted, manifest, page) = source
            .write(|w| {
                let workspace = TypedRowId::new(
                    Table::Workspaces,
                    w.insert(Table::Workspaces, json!({"name":"Workspace"}).as_object().unwrap().clone())?,
                )?;
                let deleted = TypedRowId::new(
                    Table::Issues,
                    w.insert(
                        Table::Issues,
                        json!({"workspaceId":workspace.id(), "title":"Deleted"}).as_object().unwrap().clone(),
                    )?,
                )?;
                record_archive(w, workspace.id(), &import)?;
                record_row(w, workspace.id(), deleted.table().name(), deleted.id(), false, None)?;
                w.delete(Table::Issues, deleted.id())?;
                assert!(w.baseline_workspace_rows_v2(&workspace)?.contains(&deleted));
                let missing = TypedRowId::new(Table::Issues, new_id(Table::Issues))?;
                assert!(w.baseline_source_document_v2(&missing).is_err());
                let root = w.baseline_row_v2(workspace.clone(), BaselineOriginV2::Legacy, |_| true)?.unwrap();
                let page = BaselinePageV2::new(0, vec![root]);
                let manifest =
                    BaselineManifestV2::new(workspace.clone(), Some(import.clone()), vec![page.digest(test_hash)?]);
                let id = manifest.digest(test_hash)?;
                w.begin_baseline_v2(
                    id,
                    &manifest,
                    BaselineTargetV2::Source { legacy_head: w.baseline_legacy_head_v2()? },
                    test_hash,
                )?;
                w.install_baseline_page_with_coverage_v2(id, &page, test_hash, |row| row == &workspace)?;
                assert!(w.scoped_baseline_source_document_v2(&deleted, Some(&import))?.is_none());
                assert_eq!(w.sync_row_state_v2(&deleted)?, SyncRowStateV2::Tombstoned(RowOrigin::Imported(import)));
                assert!(w.next_scoped_baseline_v2(0)?.is_none());
                w.activate_baseline_v2(id, [74; 32])?;
                Ok((workspace, deleted, manifest, page))
            })
            .unwrap();
        replica
            .write(|w| {
                let id = manifest.digest(test_hash)?;
                w.begin_baseline_v2(id, &manifest, BaselineTargetV2::Replica, test_hash)?;
                w.install_baseline_page_v2(id, &page, test_hash)?;
                assert!(w.get(Table::Workspaces, workspace.id())?.is_some());
                assert!(w.get(Table::Issues, deleted.id())?.is_none());
                assert!(!w.sync_has_origin_v2(&deleted)?);
                Ok(())
            })
            .unwrap();
    }
}
