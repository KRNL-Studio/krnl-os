//! An isolated checkpoint reader. Its App is never served or started.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use base64::prelude::{Engine, BASE64_STANDARD};
use krnl_core::{new_id, Table};
use krnl_identity::{DeviceRoot, RecoveryWords, UserKeys};
use krnl_store::Store;
use krnl_sync::backup::restore::ReadOnlyCheckpoint;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::backup_host::restore::{project_restored_owner, publish_attachments};
use crate::functions::{self, Query, Run};
use crate::rpc::Ctx;
use crate::sync_host::SyncHost;
use crate::{storage, App, Identity};

const ATTACHMENT_PAGE: usize = 128 * 1024;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum SnapshotRead {
    Query { path: String, args: Value },
    Files,
    Part { storage_id: String, offset: u64 },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct File {
    storage_id: String,
    name: String,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CopyInfo {
    pub workspace_id: String,
    pub checkpoint_at: u64,
}

pub(crate) struct RecoveredCopy {
    pub info: CopyInfo,
    app: App,
    owner: String,
    files: BTreeMap<String, File>,
    // Drop the encrypted databases after the App closes its connections.
    _directory: CopyDirectory,
}

struct CopyDirectory(PathBuf);

impl CopyDirectory {
    fn create(parent: &Path) -> Result<Self> {
        let path = parent.join(format!(".backup-copy-{}", new_id(Table::Workspaces)));
        let mut directory = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            directory.mode(0o700);
        }
        directory.create(&path)?;
        Ok(Self(path))
    }
}

impl Drop for CopyDirectory {
    fn drop(&mut self) {
        for name in [
            "app.db",
            "app.db-wal",
            "app.db-shm",
            "app.db-journal",
            "app.db.krnl-lock",
            "sync.db",
            "sync.db-wal",
            "sync.db-shm",
            "sync.db-journal",
            "sync.db.krnl-lock",
        ] {
            let _ = std::fs::remove_file(self.0.join(name));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

pub(crate) fn recovery_query(path: &str) -> Option<Query> {
    if !matches!(path, "exports:plan" | "exports:page") {
        return None;
    }
    let Run::Query(run) = functions::find(path, "query")? else { return None };
    Some(run)
}

impl RecoveredCopy {
    pub(crate) fn open(parent: &Path, verified: ReadOnlyCheckpoint, words: &RecoveryWords) -> Result<Self> {
        let directory = CopyDirectory::create(parent)?;
        let store = Store::open(&directory.0.join("app.db"), &krnl_identity::crypto::random32())?;
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: String::new(),
            email: String::new(),
        };
        let app = Arc::new(App::with_sync(store, identity, None, &directory.0, DeviceRoot::generate())?);
        let host = SyncHost::prepare_with_hosted_backup(&app, false)?;
        let state = host.enrollment().materialize_backup(
            &verified.snapshot,
            verified.reference,
            UserKeys::from_words(words).id(),
            publish_attachments,
        )?;
        app.store.write(|write| project_restored_owner(write, &state))?;
        let frontier = &verified.snapshot.frontier;
        let owner = frontier.owner_row.id().to_owned();
        let workspace_id = frontier.workspace_row.id().to_owned();
        let files = app.store.read(|read| {
            verified
                .snapshot
                .attachments()
                .iter()
                .map(|attachment| {
                    let body = &attachment.manifest.body;
                    let storage_id = body.storage.id().to_owned();
                    let claim = read
                        .get(body.claim.table(), body.claim.id())?
                        .context("recovered attachment claim is missing")?;
                    let name = claim.get("name").and_then(Value::as_str).unwrap_or("Attachment").to_owned();
                    Ok((storage_id.clone(), File { storage_id, name, size: body.size }))
                })
                .collect::<Result<BTreeMap<_, _>>>()
        })?;
        ensure!(host.profile().workspace()?.is_none(), "read-only recovery was activated");
        drop(host);
        let app = Arc::try_unwrap(app).map_err(|_| anyhow::anyhow!("read-only recovery app is still shared"))?;
        Ok(Self {
            app,
            owner,
            files,
            info: CopyInfo { workspace_id, checkpoint_at: verified.at_ms },
            _directory: directory,
        })
    }

    pub(crate) fn read(&self, request: SnapshotRead) -> Result<Value> {
        match request {
            SnapshotRead::Query { path, args } => {
                let query = recovery_query(&path).context("recovered copy only accepts read-only export queries")?;
                ensure!(
                    args.get("workspaceId").and_then(Value::as_str) == Some(self.info.workspace_id.as_str()),
                    "recovered copy belongs to a different workspace"
                );
                let ctx = Ctx::new(&self.app, &self.app.identity).with_signed_user(&self.owner);
                self.app.store.read(|read| Ok(query(&ctx, read, args)?.into_inner()))
            }
            SnapshotRead::Files => Ok(json!(self.files.values().collect::<Vec<_>>())),
            SnapshotRead::Part { storage_id, offset } => {
                let file = self.files.get(&storage_id).context("attachment is outside this checkpoint")?;
                self.app.store.read(|read| {
                    let bytes = storage::read_sync_blob_part(read, &storage_id, offset, ATTACHMENT_PAGE)?;
                    Ok(json!({"data":BASE64_STANDARD.encode(&bytes), "done":offset + bytes.len() as u64 == file.size}))
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_recovered_copy_gate_checks_the_live_function_registry() {
        let mut accepted = Vec::new();
        let mut refused = 0;
        for (path, run) in functions::all() {
            let query = recovery_query(path);
            match run {
                Run::Mutation(_) | Run::Action(_) => {
                    assert!(query.is_none(), "recovered copy exposed {path}");
                    refused += 1;
                }
                Run::Query(_) if query.is_some() => accepted.push(*path),
                Run::Query(_) => {}
            }
        }
        accepted.sort_unstable();
        assert_eq!(accepted, ["exports:page", "exports:plan"]);
        assert!(refused > 0);
        assert!(serde_json::from_value::<SnapshotRead>(json!({
            "kind":"query","path":"exports:plan","args":{},"action":"mutation"
        }))
        .is_err());
    }
}
