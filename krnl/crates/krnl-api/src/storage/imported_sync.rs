//! Durable source provenance for storage rows received through an authorized blob.

use anyhow::{ensure, Result};
use krnl_core::sync_types::ImportOrigin;
use krnl_core::{id::is_id_of, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{Read, Write};
use serde::{Deserialize, Serialize};

use super::SyncBlobSpec;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlobImportReceipt {
    pub claim: String,
    pub origin: ImportOrigin,
}

pub(super) fn check(w: &Read<'_>, spec: &SyncBlobSpec) -> Result<()> {
    check_receipt(w, &spec.storage_id, &spec.workspace_id, spec.import.as_ref())
}

fn check_receipt(w: &Read<'_>, storage: &str, workspace: &str, expected: Option<&BlobImportReceipt>) -> Result<()> {
    let present: bool = w.conn().query_row(
        "select exists(select 1 from sqlite_schema where name = 'sync_blob_import_receipts_v1' and type = 'table')",
        [],
        |row| row.get(0),
    )?;
    let saved = if present {
        w.conn()
            .query_row(
                "select receipt from sync_blob_import_receipts_v1 where storage = ?1 and workspace = ?2",
                [storage, workspace],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .map(|receipt| serde_json::from_str::<BlobImportReceipt>(&receipt))
            .transpose()?
    } else {
        None
    };
    ensure!(saved.as_ref() == expected, "attachment import provenance differs from the published receipt");
    Ok(())
}

pub(super) fn keep(w: &Write<'_>, spec: &SyncBlobSpec) -> Result<()> {
    remember_blob_import(w, &spec.storage_id, &spec.workspace_id, &spec.manifest, spec.import.as_ref())
}

/// Persist archive provenance with bytes already authenticated by normal sync or checkpoint replay.
pub(crate) fn remember_blob_import(
    w: &Write<'_>,
    storage: &str,
    workspace: &str,
    manifest: &[u8; 32],
    receipt: Option<&BlobImportReceipt>,
) -> Result<()> {
    let Some(receipt) = receipt else { return check_receipt(w, storage, workspace, None) };
    ensure!(
        [Table::DocMedia, Table::IssueMedia, Table::BoardMedia].iter().any(|table| is_id_of(&receipt.claim, *table)),
        "invalid imported attachment claim"
    );
    w.conn().execute_batch(
        "create table if not exists sync_blob_import_receipts_v1 (
             storage text primary key, workspace text not null, manifest blob not null,
             receipt text not null
         ) without rowid",
    )?;
    w.conn().execute(
        "insert into sync_blob_import_receipts_v1 values (?1, ?2, ?3, ?4) on conflict(storage) do nothing",
        (storage, workspace, manifest.as_slice(), serde_json::to_string(receipt)?),
    )?;
    check_receipt(w, storage, workspace, Some(receipt))
}
