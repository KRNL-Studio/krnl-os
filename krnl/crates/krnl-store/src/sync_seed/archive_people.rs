//! Version 3 of the signed baseline can attribute a shared person to its own verified archive.

use anyhow::{ensure, Result};
use krnl_core::sync_types::{ImportOrigin, TypedRowId, FORMAT};
use krnl_core::Table;
use serde::{Deserialize, Serialize};

use super::BaselineManifestV2;

pub(super) const ARCHIVE_PEOPLE_FORMAT: u16 = 3;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchivePersonPin {
    pub user: TypedRowId,
    pub origin: ImportOrigin,
}

impl BaselineManifestV2 {
    pub fn with_archive_people(
        workspace: TypedRowId,
        import: ImportOrigin,
        pages: Vec<[u8; 32]>,
        people: Vec<ArchivePersonPin>,
    ) -> Result<Self> {
        let manifest = Self {
            format: ARCHIVE_PEOPLE_FORMAT,
            workspace,
            import: Some(import),
            pages,
            people,
            native_users: vec![],
        };
        manifest.validate()?;
        Ok(manifest)
    }

    pub fn archive_people_format(&self) -> bool {
        self.format == ARCHIVE_PEOPLE_FORMAT
    }

    pub fn archive_for_person(&self, id: &TypedRowId) -> Option<&ImportOrigin> {
        self.people.binary_search_by(|pin| pin.user.cmp(id)).ok().map(|position| &self.people[position].origin)
    }

    pub(super) fn validate_archive_people(&self) -> Result<()> {
        if self.format == FORMAT {
            ensure!(self.people.is_empty(), "v2 baseline cannot name secondary archive origins");
            return Ok(());
        }
        ensure!(self.format == ARCHIVE_PEOPLE_FORMAT, "unsupported baseline manifest format");
        let primary =
            self.import.as_ref().ok_or_else(|| anyhow::anyhow!("archive people require a primary archive"))?;
        ensure!(
            self.people.windows(2).all(|pair| pair[0].user < pair[1].user)
                && self.people.iter().all(|pin| {
                    pin.user.table() == Table::Users && &pin.origin != primary && pin.origin.importer_plan != 0
                }),
            "invalid signed archive people inventory"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use krnl_core::new_id;
    use krnl_core::sync_types::RowOrigin;
    use serde_json::{json, Value};

    use super::*;
    use crate::import_provenance::{record_archive, record_row};
    use crate::sync_rebuild::SyncRowStateV2;
    use crate::sync_seed::{BaselineOriginV2, BaselinePageV2, BaselineTargetV2};
    use crate::Store;

    fn hash(input: &[u8]) -> [u8; 32] {
        // The fixture needs a stable hash, not a cryptographic witness.
        let mut output = [0u8; 32];
        for (at, byte) in input.iter().enumerate() {
            output[at % 32] = output[at % 32].wrapping_mul(17).wrapping_add(*byte);
        }
        output
    }

    #[test]
    fn archive_people_keep_their_verified_origin_across_the_signed_baseline() {
        let dir = std::env::temp_dir().join(new_id(Table::Workspaces));
        std::fs::create_dir_all(&dir).unwrap();
        let source = Store::open(&dir.join("source.db"), &[9; 32]).unwrap();
        let replica = Store::open(&dir.join("replica.db"), &[10; 32]).unwrap();
        let primary = ImportOrigin { archive_sha256: [5; 32], importer_plan: 2 };
        let earlier = ImportOrigin { archive_sha256: [3; 32], importer_plan: 2 };
        let (workspace, person) = source
            .write(|w| {
                let workspace = TypedRowId::new(
                    Table::Workspaces,
                    w.insert(Table::Workspaces, json!({"name":"Later workspace"}).as_object().unwrap().clone())?,
                )?;
                let person = TypedRowId::new(
                    Table::Users,
                    w.insert(Table::Users, json!({"name":"Shared person"}).as_object().unwrap().clone())?,
                )?;
                let old_workspace = new_id(Table::Workspaces);
                record_archive(w, &old_workspace, &earlier)?;
                record_row(w, &old_workspace, person.table().name(), person.id(), false, None)?;
                record_archive(w, workspace.id(), &primary)?;
                Ok((workspace, person))
            })
            .unwrap();
        let (page, head) = source
            .read(|r| {
                let rows = [(&person, BaselineOriginV2::ImportedPerson), (&workspace, BaselineOriginV2::Imported)]
                    .into_iter()
                    .map(|(row, origin)| Ok(r.baseline_row_v2(row.clone(), origin, |_| true)?.unwrap()))
                    .collect::<Result<Vec<_>>>()?;
                Ok((BaselinePageV2::new(0, rows), r.baseline_legacy_head_v2()?))
            })
            .unwrap();
        let pages = vec![page.digest(hash).unwrap()];
        let alternate = |origin| ArchivePersonPin { user: person.clone(), origin };
        let manifest = BaselineManifestV2::with_archive_people(
            workspace.clone(),
            primary.clone(),
            pages.clone(),
            vec![alternate(earlier.clone())],
        )
        .unwrap();
        let forged = BaselineManifestV2::with_archive_people(
            workspace.clone(),
            primary.clone(),
            pages.clone(),
            vec![alternate(ImportOrigin { archive_sha256: [77; 32], importer_plan: 2 })],
        )
        .unwrap();
        assert_ne!(manifest.digest(hash).unwrap(), forged.digest(hash).unwrap());
        let install = |store: &Store, manifest: &BaselineManifestV2, target| {
            let id = manifest.digest(hash).unwrap();
            store.write(|w| {
                w.begin_baseline_v2(id, manifest, target, hash)?;
                w.install_baseline_page_v2(id, &page, hash)?;
                Ok(())
            })
        };
        assert!(install(&source, &forged, BaselineTargetV2::Source { legacy_head: head }).is_err());
        assert!(source.read(|r| r.baseline_progress_v2()).unwrap().is_none());
        install(&source, &manifest, BaselineTargetV2::Source { legacy_head: head }).unwrap();
        install(&replica, &manifest, BaselineTargetV2::Replica).unwrap();
        assert_eq!(
            replica.read(|r| r.sync_row_state_v2(&person)).unwrap(),
            SyncRowStateV2::Live(RowOrigin::Imported(earlier))
        );

        let v2 = BaselineManifestV2::new(workspace.clone(), Some(primary.clone()), pages.clone());
        let mut encoded = serde_json::to_value(&manifest).unwrap();
        assert_eq!(encoded["format"], 3);
        encoded["format"] = Value::from(2);
        assert!(serde_json::from_value::<BaselineManifestV2>(encoded).unwrap().digest(hash).is_err());
        assert!(serde_json::to_value(v2).unwrap().get("people").is_none());
        assert!(BaselineManifestV2::with_archive_people(
            workspace.clone(),
            primary.clone(),
            pages,
            vec![ArchivePersonPin { user: workspace, origin: alternate(primary).origin }]
        )
        .is_err());
    }
}
