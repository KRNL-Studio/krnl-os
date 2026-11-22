use anyhow::Result;
use krnl_core::{sync_types::TypedRowId, Table};
use krnl_store::import_provenance::row_origin;
use krnl_store::{Doc, Write};

pub(super) fn promote(w: &Write<'_>, table: Table, id: &str, created: f64, doc: Doc) -> Result<()> {
    let row = TypedRowId::new(table, id.to_owned())?;
    if let Some(origin) = row_origin(w, &row)? {
        w.insert_moved_with_origin(table, id, created, doc, origin)
    } else {
        w.insert_moved(table, id, created, doc)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_core::{new_id, sync_types::ImportOrigin};
    use krnl_store::import_provenance::{record_archive, record_row};
    use serde_json::json;

    #[test]
    fn sync_captures_late_attachment_claim_with_verified_import_origin() {
        let world = crate::functions::world::World::new("late-archive-attachment-claim");
        let member = &world.me;
        let workspace = &world.ws;
        let claim = new_id(Table::BoardMedia);
        let archive = ImportOrigin { archive_sha256: [23; 32], importer_plan: 1 };
        world
            .app
            .store
            .write(|w| {
                record_archive(w, workspace, &archive)?;
                record_row(w, workspace, Table::BoardMedia.name(), &claim, true, None)?;
                w.enable_sync_capture_v2([19; 32])?;
                promote(
                    w,
                    Table::BoardMedia,
                    &claim,
                    68.0,
                    crate::functions::fields(json!({
                        "boardId": new_id(Table::Boards), "storageId": new_id(Table::Storage), "createdBy": member
                    })),
                )?;
                Ok(())
            })
            .unwrap();
        world
            .app
            .store
            .read(|r| {
                let rows = r.sync_outbox_v2(0, 16)?;
                let captured = rows.values().flatten().find(|item| item.mutation.row.id() == claim).unwrap();
                assert_eq!(captured.mutation.origin, krnl_core::sync_types::RowOrigin::Imported(archive));
                Ok(())
            })
            .unwrap();
    }
}
