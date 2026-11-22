use anyhow::{ensure, Context, Result};
use krnl_core::Table;
use krnl_identity::{Hash32, RecoveryWords, State};
use krnl_store::Write;
use krnl_sync::backup::{export::Attachment, restore::RestoreTrust};
use serde_json::json;

use super::{BackupHost, Transport};
use crate::storage;

impl<T: Transport> BackupHost<'_, T> {
    /// Use a separate, unopened profile owned by the desktop's staging lifecycle.
    pub async fn restore_into_stage(&self, activation: Hash32, words: &RecoveryWords, device_name: &str) -> Result<()> {
        krnl_sync::backup::restore::restore(
            self.host.enrollment(),
            &self.client,
            RestoreTrust { pin: self.pin, activation },
            words,
            device_name,
            publish_attachments,
        )
        .await
    }

    /// Run against today's witnessed head. Recovery never enables execution on the strength
    /// of a backup snapshot alone, including actions absent from the captured fence evidence.
    pub async fn with_authority<R>(&self, effect: impl FnOnce(&State) -> Result<R>) -> Result<R> {
        let status = self.refresh().await?;
        self.host.enrollment().with_backup_authority(status, false, effect)
    }
}

fn publish_attachments(write: &Write<'_>, state: &State, files: &[Attachment]) -> Result<()> {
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
    let manifest_id = hex::encode(file.manifest.id()?.0);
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
            return Ok(());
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
    Ok(())
}
