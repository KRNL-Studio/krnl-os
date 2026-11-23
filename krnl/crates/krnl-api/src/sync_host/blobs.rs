use anyhow::{ensure, Context, Result};
use iroh::{EndpointAddr, EndpointId};
use krnl_core::sync_types::{Feature, Scope, TypedRowId};
use krnl_core::Table;
use krnl_identity::{DeviceId, Hash32, SignedEntry, State, WorkspaceId};
use krnl_store::{Doc, Read, Store, Write};
use krnl_sync::blob_transfer::{VerifiedBlob, BLOB_PART_BYTES};
use krnl_sync::net::attachments::AttachmentDialler;
use krnl_sync::net::framing::{BadBlobPart, PageRequest, Target};
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, Weak};

use super::{feature_scope, signed_state, Policy, Profile, SyncHost};
use crate::access::{self, Access, Place};
use crate::functions::{doc_content, files_access};
use crate::scheduler;
use crate::storage::{
    self, describe_sync_blob as describe_attachment, SyncBlobDigestMismatch, SyncBlobProgress, SyncBlobRoute,
    SyncBlobSpec,
};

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

// Disk-full state cannot be written to the exhausted database. Keep it only
// for live profiles. Durable staging is still recovered from the store.
static DISK_BLOCKED: Mutex<Vec<Weak<Profile>>> = Mutex::new(Vec::new());

fn set_disk_blocked(profile: &Arc<Profile>, disk_full: bool) {
    let mut blocked = DISK_BLOCKED.lock().unwrap();
    blocked.retain(|owner| owner.strong_count() != 0);
    let owner = Arc::downgrade(profile);
    if disk_full {
        if !blocked.iter().any(|entry| entry.ptr_eq(&owner)) {
            blocked.push(owner);
        }
    } else {
        blocked.retain(|entry| !entry.ptr_eq(&owner));
    }
}

fn disk_blocked(profile: &Arc<Profile>) -> bool {
    DISK_BLOCKED.lock().unwrap().iter().any(|entry| entry.ptr_eq(&Arc::downgrade(profile)))
}

/// Files with a live signed claim whose verified bytes are still being received.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentStatus {
    pub pending_files: u64,
    pub pending_bytes: u64,
    pub blocked_reason: Option<&'static str>,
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
    #[cfg(not(any(test, feature = "test-identities")))]
    pub(super) fn queue_attachment_manifests(&self) -> bool {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return false };
        let Ok(permit) = self.attachment_manifests.clone().try_acquire_owned() else { return true };
        let host = self.app.upgrade().and_then(|app| app.sync.0.lock().unwrap().upgrade());
        let Some(host) = host else { return true };
        runtime.spawn_blocking(move || {
            let _permit = permit;
            // One page per job lets the normal poll schedule continue checking
            // source rows, and bounds work started while this core is running.
            if let Err(error) = host.publish_local_attachments() {
                tracing::warn!("attachment manifests remain pending: {error:#}");
            }
        });
        true
    }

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
            let state = self.sync.attachment_scan_state(&workspace)?;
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
            host.attachment_parts((device, endpoint), &state, id, &claim, scope, true)
        })
        .await??;
        let Some(parts) = pending else { return Ok(false) };
        if let Some(target) = parts.targets().next() {
            let result = node.pull(peer.clone(), PageRequest { targets: vec![target], start_at: 0 }).await;
            if let Err(error) = &result {
                self.record_attachment_failure(peer.id, error)?;
            }
            result?;
        }
        let host = self.clone();
        tokio::task::spawn_blocking(move || {
            host.profile.store.read(|r| Ok(r.get(Table::Storage, storage.id())?.is_some()))
        })
        .await?
    }

    fn publish_staged_attachment(
        &self,
        peer: DeviceId,
        parts: &AttachmentParts,
        dialler: &AttachmentDialler,
    ) -> Result<bool> {
        let store = &self.profile.store;
        let app = self.app.upgrade().context("sync App has closed")?;
        if store.read(|r| Ok(r.get(Table::Storage, parts.storage.id())?.is_some()))? {
            return Ok(false);
        }
        let staged = store.read(|r| storage::staged_sync_blob(r, parts.storage.id()))?;
        let spec = match staged {
            Some((spec, offset)) if offset == parts.size && spec.manifest == parts.manifest.0 => spec,
            None if parts.size == 0 => {
                self.sync.with_blob_publication(peer, &parts.scope, parts.manifest, |state, blob, _| {
                    store.write(|w| {
                        let spec = attachment_spec(w, state, blob)?;
                        storage::begin_sync_blob(w, &spec)?;
                        Ok(spec)
                    })
                })?
            }
            _ => return Ok(false),
        };
        ensure!(!dialler.is_closed(), "attachment endpoint closed");
        let started = std::time::Instant::now();
        let checkpoint = self
            .policy
            .attachment_hashes
            .lock()
            .unwrap()
            .iter()
            .find(|(id, _)| id == &spec.storage_id)
            .map(|(_, checkpoint)| checkpoint.clone());
        let candidate = storage::prepare_sync_blob_from_hash(store, &spec, checkpoint.as_ref())?;
        let (_, writes) =
            self.sync.with_blob_publication(peer, &parts.scope, parts.manifest, |state, blob, fence| {
                let mut policy_guard = None;
                let result = store.write_tracked(|w| {
                    policy_guard = Some(fence.guard()?);
                    ensure!(!dialler.is_closed(), "attachment endpoint closed");
                    live_attachment_claim(w, state, blob)?;
                    storage::publish_sync_blob(w, &app, &spec, &candidate, storage::Limits::default())
                });
                drop(policy_guard);
                result
            })?;
        tracing::debug!(bytes = spec.size, elapsed_ms = started.elapsed().as_millis(), "verified attachment published");
        self.policy.attachment_hashes.lock().unwrap().retain(|(id, _)| id != &spec.storage_id);
        set_disk_blocked(&self.profile, false);
        scheduler::announce(&app, &writes);
        Ok(true)
    }

    fn attachment_parts(
        &self,
        authenticated_peer: (DeviceId, EndpointId),
        state: &State,
        storage: TypedRowId,
        claim: &TypedRowId,
        scope: Scope,
        manual: bool,
    ) -> Result<Option<AttachmentParts>> {
        let (peer, endpoint) = authenticated_peer;
        if state.scope_right(&peer, &v2_address(&scope), scope.epoch).is_none()
            || state.scope_right(&self.profile.device.id(), &v2_address(&scope), scope.epoch).is_none()
        {
            return Ok(None);
        }
        let Some(signed) = self.sync.verified_attachment(&storage, claim, &scope)? else { return Ok(None) };
        let manifest = signed.id()?;
        let size = signed.body.size;
        let store = &self.profile.store;
        let Some(offset) = store.read(|r| {
            if r.get(Table::Storage, storage.id())?.is_some() {
                return Ok(Some(size));
            }
            if storage::sync_blob_peer_blocked(r, &manifest.0, endpoint.as_bytes())? {
                return Ok(None);
            }
            Ok(Some(storage::sync_blob_offset(r, storage.id(), &manifest.0)?.unwrap_or(0)))
        })?
        else {
            return Ok(None);
        };
        if manual && offset == size {
            let result = self
                .sync
                .with_verified_blob(peer, &scope, manifest, |blob| self.policy.stage_attachment(store, blob, None));
            if let Err(error) = &result {
                self.record_attachment_failure(endpoint, error)?;
            }
            result?;
        }
        Ok(Some(AttachmentParts { storage, manifest, scope, offset, size }))
    }

    fn record_attachment_failure(&self, endpoint: EndpointId, error: &anyhow::Error) -> Result<()> {
        if storage::sync_blob_disk_full(error) {
            set_disk_blocked(&self.profile, true);
        }
        let manifest = error
            .downcast_ref::<BadBlobPart>()
            .map(|error| error.manifest.0)
            .or_else(|| error.downcast_ref::<SyncBlobDigestMismatch>().map(|error| error.0));
        if let Some(manifest) = manifest {
            self.profile.store.write(|w| storage::record_sync_blob_failure(w, &manifest, endpoint.as_bytes()))?;
        }
        Ok(())
    }

    /// Reclaim staged bytes after locally applying signed access changes. Call on a blocking
    /// thread when the session becomes terminal, even if it has no peer left to pull from.
    pub fn reap_revoked_attachment_staging(&self) -> Result<()> {
        let store = &self.profile.store;
        let Some(manifest) = store.read(|r| Ok(doc_content::active_sync_manifest(r)?))? else { return Ok(()) };
        let state = self.sync.attachment_scan_state(&manifest.workspace)?;
        self.reap_staged_attachments(&manifest.workspace, &state)
    }

    fn reap_staged_attachments(&self, workspace: &TypedRowId, state: &State) -> Result<()> {
        let store = &self.profile.store;
        let staged = store.read(storage::staged_sync_blobs)?;
        for (spec, _) in staged {
            if spec.workspace_id != workspace.id() {
                continue;
            }
            let id = TypedRowId::new(Table::Storage, spec.storage_id.clone())?;
            let current = store.read(|r| {
                if storage::sync_blob_discarding(r, id.id())? {
                    return Ok(None);
                }
                attachment_route(r, state, &self.profile.device.id(), workspace, &id)
            })?;
            let keep = match (&spec.route, current) {
                (Some(old), Some(current)) => *old == current,
                (None, Some(current)) => {
                    let matches = self
                        .sync
                        .verified_attachment(&id, &current.claim, &current.scope)?
                        .map(|manifest| manifest.id())
                        .transpose()?
                        .is_some_and(|manifest| manifest.0 == spec.manifest);
                    if matches {
                        store.write(|w| storage::bind_sync_blob_route(w, &spec, current))?;
                    }
                    matches
                }
                (_, None) => false,
            };
            if !keep {
                storage::discard_sync_blob(store, &spec)?;
            }
        }
        Ok(())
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
        let profile = self.profile.upgrade().context("profile has closed")?;
        let result = self.store_attachment(&profile, store, blob, part);
        let wrote = part.is_some() || matches!(result, Ok(SyncBlobProgress::Published));
        if result.as_ref().err().is_some_and(storage::sync_blob_disk_full) {
            set_disk_blocked(&profile, true);
        } else if wrote && result.is_ok() {
            set_disk_blocked(&profile, false);
        }
        result
    }

    pub(super) fn stage_attachment_window(
        &self,
        store: &Store,
        state: &State,
        windows: &[krnl_sync::profile::VerifiedBlobWindow<'_>],
        fence: &krnl_sync::profile::BlobPolicyFence<'_>,
    ) -> Result<()> {
        let profile = self.profile.upgrade().context("profile has closed")?;
        let mut hashes = self.attachment_hashes.lock().unwrap();
        let mut policy_guard = None;
        let result = store.write(|w| {
            policy_guard = Some(fence.guard()?);
            let mut copy_budget = storage::SYNC_BLOB_COPY_BYTES;
            let mut updates = Vec::with_capacity(windows.len());
            for window in windows {
                let spec = attachment_spec(w, state, &window.blob)?;
                storage::begin_sync_blob(w, &spec)?;
                let previous = hashes.iter().find(|(id, _)| id == &spec.storage_id).map(|(_, hash)| hash);
                let checkpoint =
                    storage::stage_sync_blob_window(w, &spec, window.offset, window.parts, &mut copy_budget, previous)?;
                updates.push((spec.storage_id, checkpoint));
            }
            Ok(updates)
        });
        drop(policy_guard);
        match result {
            Ok(updates) => {
                // A checkpoint can advance only after the app transaction commits.
                for (id, checkpoint) in updates {
                    hashes.retain(|(known, _)| *known != id);
                    if let Some(checkpoint) = checkpoint {
                        if hashes.len() == 64 {
                            hashes.pop_front();
                        }
                        hashes.push_back((id, checkpoint));
                    }
                }
                set_disk_blocked(&profile, false);
                Ok(())
            }
            Err(error) => {
                if storage::sync_blob_disk_full(&error) {
                    set_disk_blocked(&profile, true);
                }
                Err(error)
            }
        }
    }

    fn store_attachment(
        &self,
        profile: &Profile,
        store: &Store,
        blob: &VerifiedBlob<'_>,
        part: Option<(u64, &[u8])>,
    ) -> Result<SyncBlobProgress> {
        let app = self.app.upgrade().context("sync App has closed")?;
        let body = blob.manifest();
        let workspace = &body.scope.workspace;
        let state = staging_state(profile, body.workspace, workspace)?;
        let (spec, progress) = store.write(|w| {
            let spec = attachment_spec(w, &state, blob)?;
            let mut progress = storage::begin_sync_blob(w, &spec)?;
            if let Some((offset, bytes)) = part {
                progress = storage::stage_sync_blob_part(w, &spec, offset, bytes)?;
            }
            Ok((spec, progress))
        })?;
        if progress != SyncBlobProgress::Pending(spec.size) {
            return Ok(progress);
        }
        // Keep the final verified part durable even if publication runs out of space.
        let started = std::time::Instant::now();
        let candidate = storage::prepare_sync_blob(store, &spec)?;
        let (progress, writes) = store.write_tracked(|w| {
            live_attachment_claim(w, &state, blob)?;
            storage::publish_sync_blob(w, &app, &spec, &candidate, storage::Limits::default())
        })?;
        tracing::debug!(bytes = spec.size, elapsed_ms = started.elapsed().as_millis(), "verified attachment published");
        scheduler::announce(&app, &writes);
        Ok(progress)
    }
}

fn attachment_spec(w: &Write, state: &State, blob: &VerifiedBlob<'_>) -> Result<SyncBlobSpec> {
    let body = blob.manifest();
    let workspace = &body.scope.workspace;
    let row = live_attachment_claim(w, state, blob)?;
    let owner = match row.get("createdBy").and_then(Value::as_str) {
        Some(owner) => owner.to_owned(),
        None => {
            let (_, user) = state.shared_principal(&body.signer).context("attachment owner is not bound")?;
            let member =
                access::unique(w, Table::Members, &[("workspaceId", json!(workspace.id())), ("userId", json!(user))])?
                    .context("attachment owner is missing")?;
            crate::functions::str_of(&member, "_id").to_owned()
        }
    };
    Ok(SyncBlobSpec {
        manifest: blob.manifest_id()?.0,
        storage_id: body.storage.id().to_owned(),
        workspace_id: workspace.id().to_owned(),
        owner,
        size: body.size,
        sha256: body.sha256,
        content_type: row.get("contentType").and_then(Value::as_str).map(str::to_owned),
        import: blob
            .import_origin()
            .map(|origin| storage::BlobImportReceipt { claim: body.claim.id().to_owned(), origin: origin.clone() }),
        route: Some(SyncBlobRoute { scope: body.scope.clone(), claim: body.claim.clone() }),
    })
}

fn live_attachment_claim(w: &Write, state: &State, blob: &VerifiedBlob<'_>) -> Result<Doc> {
    let body = blob.manifest();
    let (claim, row) = unique_claim(w, &body.storage)?.context("attachment claim is no longer unique or live")?;
    ensure!(claim == body.claim, "attachment claim changed");
    ensure!(claim_scope(w, state, &body.scope.workspace, &body.claim, &row)? == body.scope, "attachment scope changed");
    Ok(row)
}

fn attachment_route(
    r: &Read,
    state: &State,
    reader: &DeviceId,
    workspace: &TypedRowId,
    id: &TypedRowId,
) -> Result<Option<SyncBlobRoute>> {
    if state.live_device(reader).is_none() {
        return Ok(None);
    }
    let Some((claim, row)) = unique_claim(r, id)? else { return Ok(None) };
    let (table, field, _) = claim_target(claim.table()).context("invalid attachment claim table")?;
    let Some(parent) = row.get(field).and_then(Value::as_str) else { return Ok(None) };
    if r.get(table, parent)?.is_none() {
        return Ok(None);
    }
    let scope = match claim_scope(r, state, workspace, &claim, &row) {
        Ok(scope) => scope,
        Err(error)
            if matches!(
                error.downcast_ref::<krnl_core::AppError>(),
                Some(krnl_core::AppError::App { code: "forbidden" | "unavailable", .. })
            ) =>
        {
            return Ok(None)
        }
        Err(error) => return Err(error),
    };
    Ok(state.scope_right(reader, &v2_address(&scope), scope.epoch).map(|_| SyncBlobRoute { scope, claim }))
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
    if active.next().is_some() {
        return Ok(None);
    }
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
