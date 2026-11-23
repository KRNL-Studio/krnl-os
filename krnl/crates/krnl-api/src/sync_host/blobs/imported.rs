//! Advertise local imported files that predate capture, and fetch scoped files
//! needed by any replica’s already admitted attachment claims.

use anyhow::{Context, Result};
use iroh::{EndpointAddr, EndpointId};
use krnl_core::{sync_types::TypedRowId, Table};
use krnl_store::{rusqlite::OptionalExtension, Read, Store};
use krnl_sync::{net::framing::PageRequest, profile::PullProgress};
use std::collections::BTreeMap;
use std::sync::Arc;

use super::{
    active, attachment_route, claim_scope, describe_attachment, disk_blocked, signed_state, storage_id,
    AttachmentParts, AttachmentStatus, SyncHost,
};
use crate::{functions::doc_content::active_sync_manifest, storage};

const PUBLISH: &str = "sync:imported-attachment-publish/1";
// Retain the cursor key from the archive-only implementation.
const FETCH: &str = "sync:imported-attachment-fetch/1";
// 32 parts carry at most 7.5 MiB. Leave the remaining half MiB of the 8 MiB
// framed round for the request, frame headers, acknowledgments and close.
const FETCH_PARTS: usize = 32;

struct AttachmentPage {
    parts: Vec<AttachmentParts>,
    cursor: Option<ClaimCursor>,
    last_requested: Option<ClaimCursor>,
    finished: bool,
}

impl AttachmentPage {
    fn observed(&self, store: &Store) -> Result<(bool, bool)> {
        store.read(|r| {
            let (mut advanced, mut unfinished) = (false, false);
            for part in &self.parts {
                if r.get(Table::Storage, part.storage.id())?.is_some() {
                    advanced = true;
                } else {
                    unfinished = true;
                    let offset = storage::sync_blob_offset(r, part.storage.id(), &part.manifest.0)?;
                    advanced |= offset.is_some_and(|offset| offset > part.offset);
                }
            }
            Ok((advanced, unfinished))
        })
    }
}

type ClaimCursor = (u32, String);

const CLAIMS: &str = "with claims(tbl,id,storage) as (
    select 1,m.id,m.doc ->> '$.storageId' from docMedia m
      join docs p on p.id=m.doc ->> '$.docId' where p.doc ->> '$.workspaceId' = ?1
    union all select 2,m.id,m.doc ->> '$.storageId' from issueMedia m
      join issues p on p.id=m.doc ->> '$.issueId' where p.doc ->> '$.workspaceId' = ?1
    union all select 3,m.id,m.doc ->> '$.storageId' from boardMedia m
      join boards p on p.id=m.doc ->> '$.boardId' where p.doc ->> '$.workspaceId' = ?1
)";

fn page(r: &Read<'_>, key: &str, workspace: &TypedRowId, present: bool) -> Result<(ClaimCursor, Vec<ClaimCursor>)> {
    let cursor: Option<String> =
        r.conn().query_row("select value from meta where key=?1", [key], |r| r.get(0)).optional()?;
    let cursor = cursor.as_deref().map(serde_json::from_str::<ClaimCursor>).transpose()?.unwrap_or_default();
    let rows = r
        .conn()
        .prepare_cached(&format!(
            "{CLAIMS}
             select tbl,id from claims
             where (tbl,id) > (?2,?3) and storage is not null
               and exists(select 1 from _storage s where s.id=claims.storage)=?4
             order by tbl,id limit 32"
        ))?
        .query_map((workspace.id(), cursor.0, &cursor.1, present), |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<krnl_store::rusqlite::Result<_>>()?;
    Ok((cursor, rows))
}

fn save(store: &Store, key: &str, cursor: Option<&ClaimCursor>) -> Result<()> {
    store.write(|w| {
        let value = serde_json::to_string(&cursor.cloned().unwrap_or_default())?;
        w.conn().execute(
            "insert into meta values (?1,?2) on conflict(key) do update set value=excluded.value
             where value <> excluded.value",
            (key, value),
        )?;
        Ok(())
    })
}

fn claim(row: &ClaimCursor) -> Result<TypedRowId> {
    let table = [Table::DocMedia, Table::IssueMedia, Table::BoardMedia][row.0 as usize - 1];
    TypedRowId::new(table, row.1.clone())
}

impl SyncHost {
    /// Snapshot for the sync controller. Call on a blocking thread after applying signed rows.
    /// Pending files count even when the last bytes are staged but publication is still blocked.
    pub fn attachment_status(&self) -> Result<AttachmentStatus> {
        let store = &self.profile.store;
        let Some(manifest) = store.read(|r| Ok(active_sync_manifest(r)?))? else {
            return Ok(AttachmentStatus::default());
        };
        let workspace = &manifest.workspace;
        let state = signed_state(&self.profile, workspace)?;
        let reader = self.profile.device.id();
        if state.live_device(&reader).is_none() {
            return Ok(AttachmentStatus::default());
        }
        let mut status = store.read(|r| {
            let stages = storage::staged_sync_blobs(r)?
                .into_iter()
                .map(|(spec, offset)| (spec.storage_id.clone(), (spec, offset)))
                .collect::<BTreeMap<_, _>>();
            let mut query = r.conn().prepare_cached(&format!(
                "{CLAIMS}
                 select tbl,id,storage from claims where storage is not null
                  and not exists(select 1 from _storage s where s.id=claims.storage)"
            ))?;
            let mut rows = query.query([workspace.id()])?;
            let mut status = AttachmentStatus::default();
            while let Some(entry) = rows.next()? {
                let claim = claim(&(entry.get(0)?, entry.get(1)?))?;
                let id = match TypedRowId::new(Table::Storage, entry.get::<_, String>(2)?) {
                    Ok(id) => id,
                    Err(_) => continue,
                };
                let Some(route) = attachment_route(r, &state, &reader, workspace, &id)? else { continue };
                if route.claim != claim {
                    continue;
                }
                let staged = stages.get(id.id()).filter(|(spec, _)| spec.route.as_ref() == Some(&route));
                let missing = match staged {
                    Some((spec, offset)) => spec.size.saturating_sub(*offset),
                    None => r
                        .get(claim.table(), claim.id())?
                        .and_then(|row| row.get("size").and_then(|size| size.as_u64()))
                        .unwrap_or(0),
                };
                status.pending_files += 1;
                status.pending_bytes = status.pending_bytes.saturating_add(missing);
            }
            Ok(status)
        })?;
        if status.pending_files > 0 && disk_blocked(&self.profile) {
            status.blocked_reason = Some("disk_full");
        }
        Ok(status)
    }

    pub(super) fn publish_imported_seed_attachments(&self) -> Result<bool> {
        let store = &self.profile.store;
        let Some((workspace, rows)) = store.read(|r| {
            let Some(manifest) = active_sync_manifest(r)?.filter(|manifest| manifest.import.is_some()) else {
                return Ok(None);
            };
            let done = r
                .conn()
                .query_row("select value = 'done' from meta where key=?1", [PUBLISH], |r| r.get(0))
                .optional()?
                .unwrap_or(false);
            if done {
                return Ok(None);
            }
            let (_, rows) = page(r, PUBLISH, &manifest.workspace, true)?;
            Ok(Some((manifest.workspace, rows)))
        })?
        else {
            return Ok(false);
        };
        if rows.is_empty() {
            store.write(|w| {
                w.conn().execute(
                    "insert into meta values (?1,'done') on conflict(key) do update set value='done'",
                    [PUBLISH],
                )?;
                Ok(())
            })?;
            return Ok(false);
        }
        let state = signed_state(&self.profile, &workspace)?;
        if state.controls.authority.is_none_or(|authority| authority.device != self.profile.device.id()) {
            return Ok(false);
        }
        for entry in &rows {
            let claim = claim(entry)?;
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
            self.sync.publish_blob_manifest(scope, storage, claim, size, digest)?;
        }
        save(store, PUBLISH, rows.last())?;
        Ok(true)
    }

    pub(crate) async fn pull_with_imported_files(self: &Arc<Self>, peer: EndpointAddr) -> Result<PullProgress> {
        let mut progress = self.pull_next(peer.clone()).await?;
        // Share one bounded page among claims and return to rows before requesting
        // another attachment page. The transport owns the round deadline and lease.
        let node = self.node.lock().await;
        let node = node.as_ref().context("sync transport is stopped")?;
        let host = self.clone();
        let endpoint = peer.id;
        let Some(page) = tokio::task::spawn_blocking(move || host.attachment_page(endpoint)).await?? else {
            return Ok(progress);
        };
        let targets = page.parts.iter().flat_map(AttachmentParts::targets).take(FETCH_PARTS).collect::<Vec<_>>();
        let mut completed_page = false;
        if !targets.is_empty() {
            let requested = targets.len();
            let started = std::time::Instant::now();
            let request = PageRequest { targets, start_at: 0 };
            match node.pull(peer, request).await {
                Ok(round) => {
                    progress.committed = progress.committed.saturating_add(round.committed);
                    completed_page = round.committed > 0;
                    tracing::debug!(
                        peer = %endpoint.fmt_short(), requested, committed = round.committed,
                        elapsed_ms = started.elapsed().as_millis(),
                        "attachment page finished"
                    );
                }
                Err(error) => {
                    tracing::debug!("attachment page deferred: {error:#}");
                    let host = self.clone();
                    tokio::task::spawn_blocking(move || host.record_attachment_failure(endpoint, &error)).await??;
                }
            }
        }
        let host = self.clone();
        let advanced = tokio::task::spawn_blocking(move || {
            let store = &host.profile.store;
            let (advanced, unfinished) = page.observed(store)?;
            let cursor = if unfinished && advanced {
                page.cursor.as_ref()
            } else {
                page.last_requested.as_ref().or(page.cursor.as_ref())
            };
            save(store, FETCH, cursor)?;
            Ok::<_, anyhow::Error>(page.finished || advanced)
        })
        .await??;
        progress.more |= completed_page || advanced;
        Ok(progress)
    }

    fn attachment_page(&self, endpoint: EndpointId) -> Result<Option<AttachmentPage>> {
        let store = &self.profile.store;
        let snapshot = store.read(|r| {
            let Some(manifest) = active_sync_manifest(r)? else {
                return Ok(None);
            };
            let (cursor, rows) = page(r, FETCH, &manifest.workspace, false)?;
            Ok(Some((manifest.workspace, cursor, rows)))
        })?;
        let Some((workspace, previous, rows)) = snapshot else { return Ok(None) };
        let state = signed_state(&self.profile, &workspace)?;
        self.reap_staged_attachments(&workspace, &state)?;
        let device = state.device_by_endpoint(endpoint.as_bytes()).context("peer is not enrolled")?.card.device;
        let mut page = AttachmentPage {
            parts: Vec::new(),
            cursor: (!rows.is_empty() && previous != ClaimCursor::default()).then_some(previous),
            last_requested: None,
            finished: false,
        };
        let mut remaining = FETCH_PARTS;
        for entry in rows {
            let claim = claim(&entry)?;
            let routed = store.read(|r| {
                let Some(row) = r.get(claim.table(), claim.id())?.filter(active) else { return Ok(None) };
                let storage = storage_id(&row)?;
                let route = attachment_route(r, &state, &self.profile.device.id(), &workspace, &storage)?;
                Ok(route.filter(|route| route.claim == claim).map(|route| (storage, route.scope)))
            })?;
            if let Some((storage, scope)) = routed {
                match self.attachment_parts(device, endpoint, &state, storage, &claim, scope) {
                    Ok(Some(part)) => {
                        let count = part.targets().take(remaining).count();
                        if count == 0 {
                            page.finished = true;
                        } else {
                            page.parts.push(part);
                            remaining -= count;
                        }
                    }
                    Ok(None) => {}
                    Err(error) => tracing::debug!("attachment claim deferred: {error:#}"),
                }
            }
            page.last_requested = Some(entry.clone());
            if page.parts.is_empty() {
                page.cursor = Some(entry);
            }
            if remaining == 0 {
                break;
            }
        }
        Ok(Some(page))
    }
}
