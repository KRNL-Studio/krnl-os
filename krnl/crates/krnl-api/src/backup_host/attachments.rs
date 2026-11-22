use std::collections::BTreeMap;

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Scope, TypedRowId, FORMAT};
use krnl_core::Table;
use krnl_identity::{DeviceKeys, State};
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::Read;
use krnl_sync::backup::attachments::claim_scope;
use krnl_sync::backup::export::Attachment;
use krnl_sync::backup::format::{PART_BYTES, PART_COUNT};
use krnl_sync::blob_transfer::{BlobManifest, SignedBlobManifest, BLOB_PART_BYTES};
use sha2::{Digest, Sha256};

use crate::storage;

pub(super) fn capture(read: &Read<'_>, state: &State, device: &DeviceKeys) -> Result<Vec<Attachment>> {
    let workspace =
        &state.shared_controls().and_then(|c| c.bootstrap.as_ref()).context("no backup bootstrap")?.workspace_row;
    let mut attachments = BTreeMap::<TypedRowId, Attachment>::new();
    let mut total = 0;
    for table in [Table::DocMedia, Table::IssueMedia, Table::BoardMedia] {
        let mut statement = read.conn().prepare_cached(&format!(
            "select id from {} where doc ->> '$.workspaceId' = ?1
             or (?2 and doc ->> '$.workspaceId' is null) order by id",
            table.name()
        ))?;
        let mut rows = statement.query((workspace, !table.in_workspace()))?;
        while let Some(row) = rows.next()? {
            let claim = TypedRowId::new(table, row.get(0)?)?;
            if !matches!(read.sync_row_state_v2(&claim)?, SyncRowStateV2::Live(_)) {
                continue;
            }
            let doc = read.get(table, claim.id())?.context("admitted backup attachment claim is missing")?;
            let id =
                doc.get("storageId").and_then(serde_json::Value::as_str).context("attachment file ID is missing")?;
            let storage = TypedRowId::new(Table::Storage, id.to_owned())?;
            let scope = claim_scope(read, state, &claim, &storage)?;
            if let Some(existing) = attachments.get(&storage) {
                ensure!(existing.manifest.body.scope == scope, "backup attachment is claimed in multiple scopes");
                continue;
            }
            let attachment = read_file(read, state, device, storage.clone(), claim, scope, &mut total)?;
            attachments.insert(storage, attachment);
        }
    }
    Ok(attachments.into_values().collect())
}

fn read_file(
    read: &Read<'_>,
    state: &State,
    device: &DeviceKeys,
    storage: TypedRowId,
    claim: TypedRowId,
    scope: Scope,
    total: &mut usize,
) -> Result<Attachment> {
    let meta = storage::get_metadata(read, storage.id())?.context("a required backup attachment is missing")?;
    *total = total.checked_add(usize::try_from(meta.size)?).context("attachments exceed the backup limit")?;
    ensure!(*total < PART_BYTES * (PART_COUNT - 1), "attachments exceed the backup limit");
    // This read also validates zero-length files' published metadata.
    let mut bytes = storage::read_sync_blob_part(read, storage.id(), meta.size, 1)
        .context("a required backup attachment is unavailable")?;
    bytes.reserve(meta.size as usize);
    for offset in (0..meta.size).step_by(BLOB_PART_BYTES) {
        bytes.extend(
            storage::read_sync_blob_part(read, storage.id(), offset, BLOB_PART_BYTES)
                .context("a required backup attachment is unavailable")?,
        );
    }
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    ensure!(meta.sha256.is_empty() || meta.sha256 == hex::encode(digest), "a required backup attachment has changed");
    let manifest = SignedBlobManifest::sign_for_storage(
        BlobManifest {
            format: FORMAT,
            workspace: state.workspace,
            scope,
            storage,
            claim,
            size: meta.size,
            sha256: digest,
            signer: device.id(),
            frontier: state.heads.clone(),
        },
        device,
        read,
        state,
    )?;
    Ok(Attachment { manifest, bytes })
}
