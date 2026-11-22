//! Archive provenance shared by the importer and the sync source. The importer commits
//! the archive record and the row inventory in the same transaction as the imported data.

use anyhow::{ensure, Result};
use krnl_core::sync_types::{ImportOrigin, TypedRowId};
use rusqlite::{params, OptionalExtension};

use crate::sync_seed::BaselineOriginV2;
use crate::{Read, Write};

/// A profile imported before provenance was recorded answers None.
pub fn workspace_origin(r: &Read, workspace_id: &str) -> Result<Option<ImportOrigin>> {
    if !has_provenance(r)? {
        return Ok(None);
    }
    Ok(r.conn()
        .query_row("select digest, plan from sync_import_archives_v2 where workspace = ?1", [workspace_id], read_origin)
        .optional()?)
}

/// Use this provenance when selecting a row for the signed baseline. Existing people
/// reused from another workspace do not acquire a second creation origin.
pub fn row_origin(r: &Read, row: &TypedRowId) -> Result<Option<ImportOrigin>> {
    if !has_provenance(r)? {
        return Ok(None);
    }
    Ok(r.conn()
        .query_row(
            "select a.digest, a.plan from sync_import_rows_v2 i
             join sync_import_archives_v2 a on a.workspace = i.workspace
             where i.tbl = ?1 and i.id = ?2",
            (row.table().name(), row.id()),
            read_origin,
        )
        .optional()?)
}

/// Called after comparing the signed control record to the profile's selected archive.
pub fn require_matching_origin(local: Option<&ImportOrigin>, signed: Option<&ImportOrigin>) -> Result<()> {
    ensure!(local == signed, "workspace import archive or importer plan does not match");
    Ok(())
}

fn has_provenance(r: &Read) -> Result<bool> {
    Ok(r.conn().query_row(
        "select exists(select 1 from sqlite_schema where type = 'table' and name = 'sync_import_archives_v2')",
        [],
        |row| row.get(0),
    )?)
}

fn read_origin(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImportOrigin> {
    Ok(ImportOrigin { archive_sha256: row.get(0)?, importer_plan: row.get(1)? })
}

pub fn record_archive(w: &Write, workspace: &str, origin: &ImportOrigin) -> Result<()> {
    // These tables appear with the first verified import and commit with its app rows.
    w.conn().execute_batch(
        "create table if not exists sync_import_archives_v2 (
             workspace text primary key, digest blob not null check(length(digest) = 32), plan integer not null
         ) without rowid;
         create table if not exists sync_import_rows_v2 (
             tbl text not null, id text not null, workspace text not null, kept integer not null,
             original text, primary key (tbl, id)
         ) without rowid;",
    )?;
    w.conn().execute(
        "insert into sync_import_archives_v2 values (?1, ?2, ?3)",
        params![workspace, origin.archive_sha256.as_slice(), origin.importer_plan],
    )?;
    Ok(())
}

pub fn record_row(
    w: &Write,
    workspace: &str,
    table: &str,
    id: &str,
    kept: bool,
    original: Option<String>,
) -> Result<()> {
    w.conn().execute(
        "insert into sync_import_rows_v2 values (?1, ?2, ?3, ?4, ?5)",
        params![table, id, workspace, kept, original],
    )?;
    Ok(())
}

/// Pick an origin from the importer's verified row inventory in the source snapshot.
/// A row made after the import has no archive entry and gets the native baseline origin.
pub fn source_seed_origin(read: &Read<'_>, row: &TypedRowId, pin: Option<&ImportOrigin>) -> Result<BaselineOriginV2> {
    let Some(origin) = row_origin(read, row)? else { return Ok(BaselineOriginV2::Legacy) };
    require_matching_origin(Some(&origin), pin)?;
    Ok(BaselineOriginV2::Imported)
}

#[cfg(test)]
mod tests {
    use krnl_core::{new_id, Table};

    use super::*;

    #[test]
    fn source_seed_origin_distinguishes_imported_and_native_rows_in_one_workspace() {
        let path = std::env::temp_dir().join(format!("impsync-origin-{}.db", new_id(Table::Workspaces)));
        let store = crate::Store::open(&path, &[17; 32]).unwrap();
        let workspace = new_id(Table::Workspaces);
        let imported = TypedRowId::new(Table::Projects, new_id(Table::Projects)).unwrap();
        let native = TypedRowId::new(Table::Projects, new_id(Table::Projects)).unwrap();
        let archive = ImportOrigin { archive_sha256: [3; 32], importer_plan: 2 };
        let wrong_archive = ImportOrigin { archive_sha256: [4; 32], importer_plan: 2 };
        let wrong_plan = ImportOrigin { archive_sha256: [3; 32], importer_plan: 3 };
        store
            .write(|w| {
                record_archive(w, &workspace, &archive)?;
                record_row(w, &workspace, imported.table().name(), imported.id(), false, None)?;
                assert_eq!(workspace_origin(w, &workspace)?, Some(archive.clone()));
                assert_eq!(source_seed_origin(w, &imported, Some(&archive))?, BaselineOriginV2::Imported);
                assert_eq!(source_seed_origin(w, &native, Some(&archive))?, BaselineOriginV2::Legacy);
                assert!(source_seed_origin(w, &imported, None).is_err());
                assert!(source_seed_origin(w, &imported, Some(&wrong_archive)).is_err());
                assert!(source_seed_origin(w, &imported, Some(&wrong_plan)).is_err());
                Ok(())
            })
            .unwrap();
    }
}
