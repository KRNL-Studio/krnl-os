//! Keep other locally imported workspaces out of the active workspace's outbox.

use std::collections::BTreeSet;

use anyhow::{ensure, Context, Result};
use krnl_core::Table;
use serde_json::Value;

use crate::import_provenance::workspace_origin;
use crate::{Doc, Read, Write};

impl Write<'_> {
    pub(super) fn captures_archive_workspace(
        &self,
        table: Table,
        id: &str,
        before: Option<&Doc>,
        after: Option<&Doc>,
    ) -> Result<bool> {
        if table == Table::Users {
            // The normal signed principal checks control this shared profile table.
            return Ok(true);
        }
        let Some(manifest) = self.baseline_manifest_v2()?.filter(|manifest| manifest.archive_people_format()) else {
            return Ok(true);
        };
        let active = manifest.workspace.id();
        let other: bool =
            self.conn()
                .query_row("select exists(select 1 from workspaces where id<>?1)", [active], |row| row.get(0))?;
        if !other {
            return Ok(true);
        }
        let old = before.map(|doc| owner(self, table, id, doc, &mut BTreeSet::new())).transpose()?.flatten();
        let new = after.map(|doc| owner(self, table, id, doc, &mut BTreeSet::new())).transpose()?.flatten();
        ensure!(
            old.as_ref().zip(new.as_ref()).is_none_or(|(old, new)| old == new),
            "a write cannot change which workspace owns a row while sync is active"
        );
        let workspace = new.or(old).with_context(|| format!("cannot verify workspace for {} {id}", table.name()))?;
        if workspace == active {
            return Ok(true);
        }
        ensure!(workspace_origin(self, &workspace)?.is_some(), "other workspace has no verified local archive");
        Ok(false)
    }
}

fn owner(
    r: &Read<'_>,
    table: Table,
    id: &str,
    doc: &Doc,
    visited: &mut BTreeSet<(u32, String)>,
) -> Result<Option<String>> {
    if table == Table::Workspaces {
        return Ok(Some(id.to_owned()));
    }
    if let Some(workspace) = doc.get("workspaceId").and_then(Value::as_str) {
        return Ok(Some(workspace.to_owned()));
    }
    if !visited.insert((table.number(), id.to_owned())) {
        return Ok(None);
    }
    let mut result = None;
    for (field, parent) in crate::sync_seed::inventory_parents(table) {
        let Some(parent_id) = doc.get(*field).and_then(Value::as_str) else { continue };
        let Some(parent_table) = krnl_core::parents::number_of(parent).and_then(Table::from_number) else { continue };
        let Some(parent) = r.get(parent_table, parent_id)? else { continue };
        if let Some(workspace) = owner(r, parent_table, parent_id, &parent, visited)? {
            ensure!(
                result.as_ref().is_none_or(|previous| previous == &workspace),
                "row names parents in multiple workspaces"
            );
            result = Some(workspace);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use krnl_core::{
        new_id,
        sync_types::{ImportOrigin, TypedRowId},
    };
    use serde_json::json;

    use super::*;
    use crate::import_provenance::record_archive;
    use crate::sync_seed::{BaselineManifestV2, BaselineTargetV2};
    use crate::Store;

    fn doc(value: Value) -> Doc {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn archive_capture_follows_the_selected_workspace_and_its_parents() {
        let dir = std::env::temp_dir().join(new_id(Table::Workspaces));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("krnl.db"), &[8; 32]).unwrap();
        store
            .write(|w| {
                let active = w.insert(Table::Workspaces, doc(json!({"name":"Active archive"})))?;
                let local = w.insert(Table::Workspaces, doc(json!({"name":"Local archive"})))?;
                let primary = ImportOrigin { archive_sha256: [1; 32], importer_plan: 2 };
                let secondary = ImportOrigin { archive_sha256: [2; 32], importer_plan: 2 };
                record_archive(w, &active, &primary)?;
                record_archive(w, &local, &secondary)?;
                let active_row = doc(json!({"workspaceId":active,"title":"Shared issue"}));
                let local_row = doc(json!({"workspaceId":local,"title":"Local issue"}));
                let local_page = w.insert(Table::Docs, doc(json!({"workspaceId":local,"title":"Local page"})))?;
                let manifest = BaselineManifestV2::with_archive_people(
                    TypedRowId::new(Table::Workspaces, active)?,
                    primary,
                    vec![[1; 32]],
                    vec![],
                )?;
                let hash = |_: &[u8]| [3; 32];
                w.begin_baseline_v2(
                    manifest.digest(hash)?,
                    &manifest,
                    BaselineTargetV2::Source { legacy_head: w.baseline_legacy_head_v2()? },
                    hash,
                )?;
                let issue = new_id(Table::Issues);
                assert!(w.captures_archive_workspace(Table::Issues, &issue, None, Some(&active_row))?);
                assert!(!w.captures_archive_workspace(Table::Issues, &issue, None, Some(&local_row))?);
                assert!(w
                    .captures_archive_workspace(Table::Issues, &issue, Some(&active_row), Some(&local_row))
                    .is_err());
                let update = doc(json!({"docId":local_page}));
                assert!(!w.captures_archive_workspace(
                    Table::DocUpdates,
                    &new_id(Table::DocUpdates),
                    None,
                    Some(&update)
                )?);
                Ok(())
            })
            .unwrap();
    }
}
