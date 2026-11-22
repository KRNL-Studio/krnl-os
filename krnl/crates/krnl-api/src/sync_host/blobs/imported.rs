//! Advertise local imported files that predate capture, and fetch scoped files
//! needed by any replica’s already admitted attachment claims.

use anyhow::Result;
use iroh::EndpointAddr;
use krnl_core::{sync_types::TypedRowId, Table};
use krnl_store::{rusqlite::OptionalExtension, Read, Store};
use krnl_sync::profile::PullProgress;
use std::sync::Arc;

use super::{active, claim_scope, describe_attachment, signed_state, storage_id, SyncHost};
use crate::functions::doc_content::active_sync_manifest;

const PUBLISH: &str = "sync:imported-attachment-publish/1";
// Retain the cursor key from the archive-only implementation.
const FETCH: &str = "sync:imported-attachment-fetch/1";
// Sixteen encrypted parts fit comfortably inside one framed round's byte and item limits.
const FETCH_PARTS: usize = 16;

type ClaimCursor = (u32, String);

const CLAIMS: &str = "with claims(tbl,id,storage) as (
    select 1,m.id,m.doc ->> '$.storageId' from docMedia m
      join docs p on p.id=m.doc ->> '$.docId' where p.doc ->> '$.workspaceId' = ?4
    union all select 2,m.id,m.doc ->> '$.storageId' from issueMedia m
      join issues p on p.id=m.doc ->> '$.issueId' where p.doc ->> '$.workspaceId' = ?4
    union all select 3,m.id,m.doc ->> '$.storageId' from boardMedia m
      join boards p on p.id=m.doc ->> '$.boardId' where p.doc ->> '$.workspaceId' = ?4
)
select tbl,id from claims
where (tbl,id) > (?1,?2) and storage is not null
  and exists(select 1 from _storage s where s.id=claims.storage)=?3
order by tbl,id limit 32";

fn page(r: &Read<'_>, key: &str, workspace: &TypedRowId, present: bool) -> Result<Vec<ClaimCursor>> {
    let cursor: Option<String> =
        r.conn().query_row("select value from meta where key=?1", [key], |r| r.get(0)).optional()?;
    let cursor = cursor.as_deref().map(serde_json::from_str::<ClaimCursor>).transpose()?.unwrap_or_default();
    let rows = r
        .conn()
        .prepare_cached(CLAIMS)?
        .query_map((cursor.0, &cursor.1, present, workspace.id()), |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<krnl_store::rusqlite::Result<_>>()?;
    Ok(rows)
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
            let rows = page(r, PUBLISH, &manifest.workspace, true)?;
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
        // Do one bounded attachment page even if signed row history has a continuation.
        let host = self.clone();
        let candidate = tokio::task::spawn_blocking(move || host.next_attachment()).await??;
        if let Some((cursor, storage)) = candidate {
            let advance = match self.pull_attachment_parts(peer, storage, FETCH_PARTS).await {
                Ok(page) => {
                    progress.committed = progress.committed.saturating_add(page.committed);
                    progress.more |= page.complete || page.committed > 0;
                    page.complete || page.committed == 0
                }
                Err(error) => {
                    // This peer may have the signed manifest without the bytes. Keep the app page
                    // progress and let the sweep try other claims and peers before revisiting it.
                    tracing::debug!("attachment page deferred: {error:#}");
                    true
                }
            };
            if advance {
                let host = self.clone();
                tokio::task::spawn_blocking(move || save(&host.profile.store, FETCH, Some(&cursor))).await??;
            }
        }
        Ok(progress)
    }

    fn next_attachment(&self) -> Result<Option<(ClaimCursor, TypedRowId)>> {
        let store = &self.profile.store;
        let snapshot = store.read(|r| {
            let Some(manifest) = active_sync_manifest(r)? else {
                return Ok(None);
            };
            let rows = page(r, FETCH, &manifest.workspace, false)?;
            Ok(Some((manifest.workspace, rows)))
        })?;
        let Some((workspace, rows)) = snapshot else { return Ok(None) };
        let state = signed_state(&self.profile, &workspace)?;
        for entry in &rows {
            let claim = claim(entry)?;
            let routed = store.read(|r| {
                let Some(row) = r.get(claim.table(), claim.id())?.filter(active) else { return Ok(None) };
                Ok(Some((storage_id(&row)?, claim_scope(r, &state, &workspace, &claim, &row)?)))
            })?;
            let Some((storage, scope)) = routed else { continue };
            if self.sync.verified_attachment(&storage, &claim, &scope)?.is_some() {
                return Ok(Some((entry.clone(), storage)));
            }
        }
        save(store, FETCH, rows.last())?;
        Ok(None)
    }
}
