use anyhow::{ensure, Context, Result};
use krnl_core::Table;
use krnl_identity::{Hash32, RecoveryWords, State};
use krnl_store::Write;
use krnl_sync::backup::{
    export::Attachment,
    format::Reference,
    restore::{ReadOnlyCheckpoint, RecoveryPreview, RestoreTrust},
};
use serde_json::json;

use super::{BackupHost, Transport};
use crate::functions::fields;
use crate::storage;
use crate::sync_host::membership_projection;

impl<T: Transport> BackupHost<'_, T> {
    pub async fn preview_restore(&self, activation: Hash32, words: &RecoveryWords) -> Result<RecoveryPreview> {
        krnl_sync::backup::restore::preview(
            self.host.enrollment(),
            &self.client,
            RestoreTrust { pin: self.pin, activation },
            words,
        )
        .await
    }

    pub async fn read_only_checkpoint(
        &self,
        activation: Hash32,
        words: &RecoveryWords,
        checkpoint: Reference,
    ) -> Result<ReadOnlyCheckpoint> {
        krnl_sync::backup::restore::open_read_only(
            self.host.enrollment(),
            &self.client,
            RestoreTrust { pin: self.pin, activation },
            words,
            checkpoint,
        )
        .await
    }

    pub async fn restore_checkpoint(
        &self,
        activation: Hash32,
        words: &RecoveryWords,
        device_name: &str,
        confirmed: Reference,
    ) -> Result<()> {
        krnl_sync::backup::restore::restore(
            self.host.enrollment(),
            &self.client,
            RestoreTrust { pin: self.pin, activation },
            words,
            device_name,
            confirmed,
            (publish_attachments, project_restored_owner),
        )
        .await
    }

    /// Run against today's witnessed head. Recovery never enables execution on the strength
    /// of a backup snapshot alone, including actions absent from the captured fence evidence.
    pub async fn with_authority<R>(&self, effect: impl FnOnce(&State) -> Result<R>) -> Result<R> {
        let status = self.refresh().await?;
        self.host.enrollment().with_backup_authority(None, |_, _| Ok(status), effect)
    }
}

pub(super) fn project_restored_owner(write: &Write<'_>, state: &State) -> Result<()> {
    let controls = state.shared_controls().context("restored workspace policy is unavailable")?;
    let workspace = &controls.bootstrap.as_ref().context("restored workspace pin is missing")?.workspace_row;
    let owner = controls.backup.as_ref().context("restored backup witness is missing")?.owner;
    let signed = state
        .member(&owner)
        .filter(|member| member.role == krnl_identity::Role::Owner)
        .context("restored owner is missing")?;
    let user = controls.bindings.get(&owner).context("restored owner binding is missing")?;
    write.project_locally(|write| {
        let member = membership_projection::find_or_create(write, workspace, user, Some(signed))?
            .context("restored membership is unavailable")?;
        ensure!(
            (member.get("kind").is_none() || member["kind"] == "human")
                && member["role"] == "owner"
                && member.get("removed").and_then(serde_json::Value::as_bool) != Some(true),
            "restored membership does not match the signed owner"
        );
        let id = member["_id"].as_str().context("restored membership ID is missing")?;
        if member.get("kind").is_none() || member.get("name").is_none() {
            write.patch(Table::Members, id, fields(json!({"kind": "human", "name": signed.card.name})))?;
        }
        write.conn().execute(
            "update _storage set doc = json_set(doc, '$.owner', ?2)
                 where doc ->> '$.workspaceId' = ?1 and doc ->> '$.syncBlobManifest' is not null
                   and doc ->> '$.owner' is null",
            (workspace, id),
        )?;
        Ok(())
    })
}

pub(super) fn publish_attachments(write: &Write<'_>, state: &State, files: &[Attachment]) -> Result<()> {
    if files.is_empty() {
        return Ok(());
    }
    let controls = state.shared_controls().context("backup attachment policy missing")?;
    let workspace = &controls.bootstrap.as_ref().context("backup bootstrap missing")?.workspace_row;
    let witness = controls.backup.as_ref().context("backup witness missing")?;
    let owner = controls.bindings.get(&witness.owner).context("backup owner binding missing")?;
    let member = write
        .first(Table::Members, &[("workspaceId", json!(workspace)), ("userId", json!(owner))])?
        .and_then(|row| row.get("_id").and_then(serde_json::Value::as_str).map(str::to_owned));
    for file in files {
        publish_attachment(write, workspace, member.as_deref(), file)?;
    }
    Ok(())
}

fn publish_attachment(write: &Write<'_>, workspace: &str, member: Option<&str>, file: &Attachment) -> Result<()> {
    let body = &file.manifest.body;
    let id = body.storage.id();
    let digest = hex::encode(body.sha256);
    let existing = write.get(Table::Storage, id)?;
    let manifest = file.manifest.id()?.0;
    let manifest_id = hex::encode(manifest);
    let receipt = file
        .manifest
        .import_origin()
        .map(|origin| storage::BlobImportReceipt { claim: body.claim.id().to_owned(), origin: origin.clone() });
    let remember_import = || storage::remember_blob_import(write, id, workspace, &manifest, receipt.as_ref());
    if let Some(row) = &existing {
        ensure!(
            row.get("workspaceId").is_none_or(|value| value.as_str() == Some(workspace))
                && row.get("size").is_none_or(|value| value.as_u64() == Some(body.size))
                && row
                    .get("sha256")
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|hash| hash.is_empty() || hash == digest),
            "restored attachment differs from pinned metadata"
        );
        if row.get("key").is_some() || row.get("path").is_some() {
            ensure!(
                row.get("syncBlobManifest").and_then(serde_json::Value::as_str) == Some(&manifest_id),
                "restored attachment ID is already in use"
            );
            ensure!(storage::describe_sync_blob(write, id)? == (body.size, body.sha256), "restored file is incomplete");
            return remember_import();
        }
    }
    let key = storage::new_path();
    let mut insert = write.conn().prepare_cached("insert into fileChunks (id, n, bytes) values (?1, ?2, ?3)")?;
    for (index, part) in file.bytes.chunks(storage::ATTACHMENT_CHUNK_BYTES).enumerate() {
        insert.execute((&key, index, part))?;
    }
    let mut row = existing.unwrap_or_default();
    let created =
        row.remove("_creationTime").and_then(|at| at.as_f64()).unwrap_or_else(|| krnl_sync::profile::now_ms() as f64);
    row.remove("_id");
    let metadata = json!({
        "workspaceId": workspace,
        "key": key, "path": key, "store": "postgres",
        "size": body.size, "sha256": digest, "syncBlobManifest": manifest_id,
    });
    row.extend(metadata.as_object().context("invalid restored attachment metadata")?.clone());
    if let Some(member) = member {
        row.insert("owner".into(), json!(member));
    }
    if !row.contains_key("contentType") {
        let claim = write.get(body.claim.table(), body.claim.id())?.context("restored attachment claim is missing")?;
        if let Some(content_type) = claim.get("contentType") {
            row.insert("contentType".into(), content_type.clone());
        }
    }
    // _storage is a device-local byte adapter and normally publishes metadata after the
    // replica activates. Here the app is closed and the pinned metadata may already exist.
    write.conn().execute(
        "insert into _storage (id, created, doc) values (?1, ?2, ?3)
         on conflict (id) do update set doc = excluded.doc",
        (id, created, serde_json::to_string(&row)?),
    )?;
    remember_import()
}
