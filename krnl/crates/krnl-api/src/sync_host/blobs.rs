use anyhow::{ensure, Context, Result};
use iroh::EndpointAddr;
use krnl_core::sync_types::{Feature, Scope, TypedRowId};
use krnl_core::Table;
use krnl_identity::{DeviceId, Hash32, SignedEntry, State, WorkspaceId};
use krnl_store::{Doc, Read, Store};
use krnl_sync::blob_transfer::{VerifiedBlob, BLOB_PART_BYTES};
use krnl_sync::net::framing::{PageRequest, Target};
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

use super::{feature_scope, signed_state, Policy, Profile, SyncHost};
use crate::access::{self, Access, Place};
use crate::functions::{doc_content, files_access};
use crate::scheduler;
use crate::storage::{self, describe_sync_blob as describe_attachment, SyncBlobProgress, SyncBlobSpec};

mod imported;

const MANIFEST_CURSOR: &str = "sync:attachment-outbox/2";
const PAGE: u32 = 64;

struct AttachmentState {
    entries: Vec<SignedEntry>,
    state: Arc<State>,
}

// The transport holds the profile gate while staging. Check the exact durable log on each
// part and reuse the state only when every signed entry is identical. The writer still
// checks the live claim and app-local folder route in its own snapshot.
fn staging_state(profile: &Profile, workspace: WorkspaceId, row: &TypedRowId) -> Result<Arc<State>> {
    static CACHED: Mutex<Option<AttachmentState>> = Mutex::new(None);
    let entries = profile.entries()?;
    let mut cached = CACHED.lock().unwrap();
    let state = match cached.as_ref() {
        Some(cached) if cached.state.workspace == workspace && cached.entries == entries => cached.state.clone(),
        _ => {
            let state = Arc::new(krnl_identity::replay(&workspace, &entries)?);
            *cached = Some(AttachmentState { entries, state: state.clone() });
            state
        }
    };
    ensure!(
        state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == row.id()),
        "attachment workspace is not the signed bootstrap row"
    );
    Ok(state)
}

struct AttachmentParts {
    storage: TypedRowId,
    manifest: Hash32,
    scope: Scope,
    offset: u64,
    size: u64,
}

impl AttachmentParts {
    fn targets(&self) -> impl Iterator<Item = Target> + '_ {
        (self.offset..self.size).step_by(BLOB_PART_BYTES).map(|offset| Target::BlobPart {
            scope: self.scope.clone(),
            manifest: self.manifest,
            offset,
        })
    }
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

    /// Fetch at most one part of an admitted attachment. Any authorized peer can resume it;
    /// true means ordinary app range reads can see the fully verified file.
    pub async fn pull_attachment(self: &Arc<Self>, peer: EndpointAddr, storage: TypedRowId) -> Result<bool> {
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
            host.attachment_parts(device, &state, id, &claim, scope)
        })
        .await??;
        let Some(parts) = pending else { return Ok(false) };
        if let Some(target) = parts.targets().next() {
            node.pull(peer, PageRequest { targets: vec![target], start_at: 0 }).await?;
        }
        let host = self.clone();
        tokio::task::spawn_blocking(move || {
            host.profile.store.read(|r| Ok(r.get(Table::Storage, storage.id())?.is_some()))
        })
        .await?
    }

    fn attachment_parts(
        &self,
        peer: DeviceId,
        state: &State,
        storage: TypedRowId,
        claim: &TypedRowId,
        scope: Scope,
    ) -> Result<Option<AttachmentParts>> {
        if state.scope_right(&peer, &v2_address(&scope), scope.epoch).is_none()
            || state.scope_right(&self.profile.device.id(), &v2_address(&scope), scope.epoch).is_none()
        {
            return Ok(None);
        }
        let Some(signed) = self.sync.verified_attachment(&storage, claim, &scope)? else { return Ok(None) };
        let manifest = signed.id()?;
        let size = signed.body.size;
        let store = &self.profile.store;
        let offset = store.read(|r| {
            if r.get(Table::Storage, storage.id())?.is_some() {
                return Ok(size);
            }
            Ok(storage::sync_blob_offset(r, storage.id(), &manifest.0)?.unwrap_or(0))
        })?;
        if offset == size {
            self.sync
                .with_verified_blob(peer, &scope, manifest, |blob| self.policy.stage_attachment(store, blob, None))?;
        }
        Ok(Some(AttachmentParts { storage, manifest, scope, offset, size }))
    }
}

impl Policy {
    pub(super) fn local_attachment_scope(
        &self,
        read: &Read,
        storage: &TypedRowId,
        capture: Option<&State>,
    ) -> Result<Option<Scope>> {
        let Some(manifest) = doc_content::active_sync_manifest(read)? else { return Ok(None) };
        if read.get(Table::Storage, storage.id())?.is_none() {
            return Ok(None);
        }
        let Some((claim, row)) = unique_claim(read, storage)? else { return Ok(None) };
        let state;
        let signed = if let Some(capture) = capture {
            capture
        } else {
            let Some(profile) = self.profile.upgrade() else { return Ok(None) };
            state = signed_state(&profile, &manifest.workspace)?;
            &state
        };
        claim_scope(read, signed, &manifest.workspace, &claim, &row).map(Some)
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
            let state = staging_state(&profile, body.workspace, workspace)?;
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
