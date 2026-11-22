use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use iroh::EndpointAddr;
use krnl_core::sync_types::{Feature, Scope, TypedRowId};
use krnl_core::Table;
use krnl_identity::State;
use krnl_store::{Doc, Read, Store};
use krnl_sync::blob_transfer::{VerifiedBlob, BLOB_PART_BYTES};
use krnl_sync::net::framing::{PageRequest, Target};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

use super::{feature_scope, signed_state, Policy, SyncHost};
use crate::access::{self, Access, Place};
use crate::functions::{doc_content, files_access};
use crate::scheduler;
use crate::storage::{self, SyncBlobProgress, SyncBlobSpec};

mod imported;

const MANIFEST_CURSOR: &str = "sync:attachment-outbox/2";
const PAGE: u32 = 64;

struct AttachmentPull {
    complete: bool,
    committed: u16,
}

impl SyncHost {
    // The app store records each local claim in the committed outbox. A separate cursor makes
    // publication recoverable across the app and protocol databases.
    pub(super) fn publish_local_attachments(&self) -> Result<bool> {
        if self.publish_imported_seed_attachments()? {
            return Ok(true);
        }
        let store = &self.profile.store;
        let (cursor, next, claims, more) = store.read(|r| {
            let cursor = r.conn().query_row(
                "select coalesce((select cast(value as integer) from meta where key = ?1), 0)",
                [MANIFEST_CURSOR],
                |row| row.get(0),
            )?;
            let outbox = r.sync_outbox_v2(cursor, PAGE)?;
            let next = outbox.keys().next_back().copied().unwrap_or(cursor);
            let more = outbox.len() == PAGE as usize;
            let claims = outbox
                .into_values()
                .flatten()
                .filter_map(|capture| {
                    let claim = capture.mutation.row;
                    (capture.after.is_some() && claim_target(claim.table()).is_some()).then_some(claim)
                })
                .collect::<std::collections::BTreeSet<_>>();
            Ok((cursor, next, claims, more))
        })?;
        if !claims.is_empty() {
            let workspace = store
                .read(|r| Ok(doc_content::active_sync_manifest(r)?.context("sync baseline is missing")?.workspace))?;
            let state = signed_state(&self.profile, &workspace)?;
            for claim in claims {
                let Some((scope, storage, size, digest)) = store.read(|r| {
                    let Some(row) = r.get(claim.table(), claim.id())?.filter(active) else { return Ok(None) };
                    let storage = storage_id(&row)?;
                    let scope = claim_scope(r, &state, &workspace, &claim, &row)?;
                    let (size, digest) = describe_attachment(r, storage.id())?;
                    Ok(Some((scope, storage, size, digest)))
                })?
                else {
                    continue;
                };
                if let Err(error) = self.sync.publish_blob_manifest(scope, storage, claim.clone(), size, digest) {
                    // An app write can remove a claim between reading its bytes and signing. A
                    // still-live claim must retain its checkpoint for a later attempt.
                    let live = store.read(|r| Ok(r.get(claim.table(), claim.id())?.is_some_and(|row| active(&row))))?;
                    if live {
                        return Err(error);
                    }
                }
            }
        }
        if next != cursor {
            store.write(|w| {
                w.conn().execute(
                    "insert into meta (key, value) values (?1, ?2)
                     on conflict(key) do update set value = excluded.value where value <> excluded.value",
                    (MANIFEST_CURSOR, next.to_string()),
                )?;
                Ok(())
            })?;
        }
        Ok(more)
    }

    /// Fetch at most one part of an admitted attachment. Repeat with the same peer to resume;
    /// true means ordinary app range reads can see the fully verified file.
    pub async fn pull_attachment(self: &Arc<Self>, peer: EndpointAddr, storage: TypedRowId) -> Result<bool> {
        Ok(self.pull_attachment_parts(peer, storage, 1).await?.complete)
    }

    async fn pull_attachment_parts(
        self: &Arc<Self>,
        peer: EndpointAddr,
        storage: TypedRowId,
        limit: usize,
    ) -> Result<AttachmentPull> {
        ensure!(storage.table() == Table::Storage, "attachment requires a storage row");
        let node = self.node.lock().await;
        let node = node.as_ref().context("sync transport is stopped")?;
        let host = self.clone();
        let endpoint = peer.id;
        let id = storage.clone();
        let pending = tokio::task::spawn_blocking(move || {
            let store = &host.profile.store;
            let workspace = store
                .read(|r| Ok(doc_content::active_sync_manifest(r)?.context("sync baseline is missing")?.workspace))?;
            let state = signed_state(&host.profile, &workspace)?;
            let device = state.device_by_endpoint(endpoint.as_bytes()).context("peer is not enrolled")?.card.device;
            let (claim, scope) = store.read(|r| {
                let (claim, row) = unique_claim(r, &id)?.context("attachment claim is missing or ambiguous")?;
                let scope = claim_scope(r, &state, &workspace, &claim, &row)?;
                Ok((claim, scope))
            })?;
            let manifest = host
                .sync
                .verified_attachment(&id, &claim, &scope)?
                .context("signed attachment manifest is missing")?
                .id()?;
            let (progress, size) = host.sync.with_verified_blob(device, &scope, manifest, |blob| {
                Ok((host.policy.stage_attachment(store, blob, None)?, blob.manifest().size))
            })?;
            Ok::<_, anyhow::Error>(match progress {
                SyncBlobProgress::Published => None,
                SyncBlobProgress::Pending(offset) => Some((scope, manifest, offset, size)),
            })
        })
        .await??;
        let Some((scope, manifest, offset, size)) = pending else {
            return Ok(AttachmentPull { complete: true, committed: 0 });
        };
        let targets = (offset..size)
            .step_by(BLOB_PART_BYTES)
            .take(limit)
            .map(|offset| Target::BlobPart { scope: scope.clone(), manifest, offset })
            .collect();
        let page = node.pull(peer, PageRequest { targets, start_at: 0 }).await?;
        let host = self.clone();
        let complete = tokio::task::spawn_blocking(move || {
            host.profile.store.read(|r| Ok(r.get(Table::Storage, storage.id())?.is_some()))
        })
        .await??;
        Ok(AttachmentPull { complete, committed: page.committed })
    }
}

impl Policy {
    pub(super) fn local_attachment_scope(&self, read: &Read, storage: &TypedRowId) -> Result<Option<Scope>> {
        let Some(profile) = self.profile.upgrade() else { return Ok(None) };
        let Some(manifest) = doc_content::active_sync_manifest(read)? else { return Ok(None) };
        if read.get(Table::Storage, storage.id())?.is_none() {
            return Ok(None);
        }
        let Some((claim, row)) = unique_claim(read, storage)? else { return Ok(None) };
        let state = signed_state(&profile, &manifest.workspace)?;
        claim_scope(read, &state, &manifest.workspace, &claim, &row).map(Some)
    }

    pub(super) fn stage_attachment(
        &self,
        store: &Store,
        blob: &VerifiedBlob<'_>,
        part: Option<(u64, &[u8])>,
    ) -> Result<SyncBlobProgress> {
        let app = self.app.upgrade().context("sync App has closed")?;
        let body = blob.manifest();
        let profile = self.profile.upgrade().context("profile has closed")?;
        let (progress, writes) = store.write_tracked(|w| {
            let row = w
                .get(body.claim.table(), body.claim.id())?
                .filter(active)
                .context("attachment claim is no longer live")?;
            ensure!(storage_id(&row)? == body.storage, "attachment claim changed");
            let workspace = &body.scope.workspace;
            let state = signed_state(&profile, workspace)?;
            ensure!(claim_scope(w, &state, workspace, &body.claim, &row)? == body.scope, "attachment scope changed");
            let owner = match row.get("createdBy").and_then(Value::as_str) {
                Some(owner) => owner.to_owned(),
                None => {
                    let (_, user) = state.shared_principal(&body.signer).context("attachment owner is not bound")?;
                    let member = access::unique(
                        w,
                        Table::Members,
                        &[("workspaceId", json!(workspace.id())), ("userId", json!(user))],
                    )?
                    .context("attachment owner is missing")?;
                    crate::functions::str_of(&member, "_id").to_owned()
                }
            };
            let spec = SyncBlobSpec {
                manifest: blob.manifest_id()?.0,
                storage_id: body.storage.id().to_owned(),
                workspace_id: workspace.id().to_owned(),
                owner,
                size: body.size,
                sha256: body.sha256,
                content_type: row.get("contentType").and_then(Value::as_str).map(str::to_owned),
                import: blob.import_origin().map(|origin| storage::BlobImportReceipt {
                    claim: body.claim.id().to_owned(),
                    origin: origin.clone(),
                }),
            };
            let mut progress = storage::begin_sync_blob(w, &spec)?;
            if let Some((offset, bytes)) = part {
                progress = storage::stage_sync_blob_part(w, &spec, offset, bytes)?;
            }
            if progress == SyncBlobProgress::Pending(spec.size) {
                progress = storage::publish_sync_blob(w, &app, &spec, storage::Limits::default())?;
            }
            Ok(progress)
        })?;
        scheduler::announce(&app, &writes);
        Ok(progress)
    }
}

fn describe_attachment(read: &Read, storage_id: &str) -> Result<(u64, [u8; 32])> {
    let meta = storage::get_metadata(read, storage_id)?.context("attachment is not published")?;
    if meta.sha256.is_empty() || meta.sha256.len() == 64 {
        return storage::describe_sync_blob(read, storage_id);
    }

    // The ordinary upload route stores its checked hash in base64. Shared storage uses hex.
    let expected = STANDARD.decode(&meta.sha256)?;
    ensure!(expected.len() == 32 && meta.size <= storage::ATTACHMENT_MAX_BYTES, "invalid attachment metadata");
    let mut sha = Sha256::new();
    for offset in (0..meta.size).step_by(BLOB_PART_BYTES) {
        sha.update(storage::read_sync_blob_part(read, storage_id, offset, BLOB_PART_BYTES)?);
    }
    let digest: [u8; 32] = sha.finalize().into();
    ensure!(digest.as_slice() == expected, "stored attachment digest does not match");
    Ok((meta.size, digest))
}

fn active(row: &Doc) -> bool {
    !row.get("removedAt").is_some_and(|value| !value.is_null() && value.as_f64() != Some(0.0))
}

fn storage_id(row: &Doc) -> Result<TypedRowId> {
    TypedRowId::new(
        Table::Storage,
        row.get("storageId").and_then(Value::as_str).context("attachment claim has no storage id")?.to_owned(),
    )
}

fn claim_target(table: Table) -> Option<(Table, &'static str, Feature)> {
    match table {
        Table::DocMedia => Some((Table::Docs, "docId", Feature::Docs)),
        Table::IssueMedia => Some((Table::Issues, "issueId", Feature::Issues)),
        Table::BoardMedia => Some((Table::Boards, "boardId", Feature::Boards)),
        _ => None,
    }
}

fn unique_claim(read: &Read, storage: &TypedRowId) -> Result<Option<(TypedRowId, Doc)>> {
    let claims = files_access::claims_of(read, storage.id())?;
    let mut active = [
        (Table::DocMedia, claims.doc_media),
        (Table::IssueMedia, claims.issue_media),
        (Table::BoardMedia, claims.board_media),
    ]
    .into_iter()
    .flat_map(|(table, docs)| docs.into_iter().filter(active).map(move |doc| (table, doc)));
    let Some((table, row)) = active.next() else { return Ok(None) };
    ensure!(active.next().is_none(), "attachment has multiple live claims");
    let claim = TypedRowId::new(table, crate::functions::str_of(&row, "_id").to_owned())?;
    Ok(Some((claim, row)))
}

fn claim_scope(read: &Read, state: &State, workspace: &TypedRowId, claim: &TypedRowId, row: &Doc) -> Result<Scope> {
    let (table, column, feature) = claim_target(claim.table()).context("invalid attachment claim table")?;
    let id = row.get(column).and_then(Value::as_str).context("attachment claim has no parent")?;
    let parent = read.get(table, id)?.context("attachment parent is missing")?;
    ensure!(
        parent.get("workspaceId").and_then(Value::as_str) == Some(workspace.id()),
        "attachment parent belongs to another workspace"
    );
    let place = if table == Table::Docs { Access::resolve_doc_place(read, &parent, None)? } else { Place::of(&parent) };
    Ok(feature_scope(read, state, workspace, &place, feature)?)
}
