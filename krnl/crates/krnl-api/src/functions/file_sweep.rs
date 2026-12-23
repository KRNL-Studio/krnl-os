//! The file sweep today's `/api/jobs` runs on its cron (hub/server/files.ts:234 `sweepFiles`), as far as
//! this device has its parts: stored files nothing claims a day after they arrived here (step 1), and the
//! nonces of single-use upload links (step 4). Steps 2 and 3 there work on `file_blobs`, its notes of R2
//! objects to remove; this device keeps every file's bytes in its own database (`fileChunks`), deleted in
//! the same write as their metadata, so it keeps no such notes (krnl/DECISIONS.md, 20 Nov 2026).

use krnl_core::AppResult;
use krnl_store::{kept_field, rusqlite::params, Read};
use serde_json::{json, Value};

use super::files_access::{CLAIM_TABLES, MEDIA_TABLES};
use super::{now_ms, Job, Jobs};
use crate::rpc::ActionCtx;
use crate::storage::{self, ORPHAN_AFTER_MS};

pub const JOBS: Jobs = &[("files:sweep", Job::Action(sweep))];

/// The most unclaimed files one run releases. TS: files.ts:234 `batch = 50`
const BATCH: i64 = 50;
/// How long an upload link's nonce is kept. TS: files.ts:279 `interval '2 hours'`
const NONCE_KEPT_MS: f64 = 2.0 * 60.0 * 60_000.0;

/// TS: hub/server/files.ts:236 unclaimed. On a device, also check kept claims, local arrival and bytes.
pub(super) fn unclaimed() -> String {
    let live = CLAIM_TABLES
        .map(|t| format!("not exists (select 1 from {t} m where m.ix_storageId_t = 4 and m.ix_storageId_v = d.id)"))
        .join(" and ");
    let [a, b, c] = MEDIA_TABLES;
    format!(
        "{live} and not exists (
             select 1 from importedRows m where m.tbl in ('{a}', '{b}', '{c}')
             and {} = d.id and json_type(case when json_valid(m.doc) then m.doc end, '$.storageId') = 'text'
         )",
        kept_field("storageId")
    )
}

/// `remote` is `storage::remote_bytes_sql` for the file's key: bytes the offloader moved to an object store
/// are kept bytes too.
fn eligible(remote: &str) -> String {
    format!(
        "d.local_arrival < ?1 and {}
         and (?3 is null or (
             json_type(d.doc, '$.workspaceId') = 'text' and d.doc ->> '$.workspaceId' != ?3
         ))
         and (exists (
             select 1 from fileChunks f where f.n = 0
             and f.id = coalesce(d.doc ->> '$.key', d.doc ->> '$.path')
         ){remote})",
        unclaimed()
    )
}

fn shared_workspace(r: &Read) -> AppResult<Option<String>> {
    Ok(super::doc_content::active_sync_manifest(r)?.map(|manifest| manifest.workspace.id().to_owned()))
}

// TS: hub/server/files.ts:234 sweepFiles
fn sweep(ctx: &ActionCtx, _: Value) -> AppResult<Value> {
    let cutoff = now_ms() - ORPHAN_AFTER_MS as f64;
    let remote =
        ctx.app.store.read(|r| storage::remote_bytes_sql(r, "coalesce(d.doc ->> '$.key', d.doc ->> '$.path')"))?;
    let eligible = eligible(&remote);
    let mut released = 0;

    // 1. Unclaimed files with local bytes and a full day of grace since their metadata arrived.
    let stale: Vec<String> = ctx.app.store.read(|r| {
        let shared = shared_workspace(r)?;
        let sql = format!("select d.id from _storage d where {eligible} order by d.local_arrival, d.id limit ?2");
        let mut stmt = r.conn().prepare(&sql)?;
        let ids = stmt.query_map(params![cutoff, BATCH, shared], |row| row.get(0))?;
        Ok(ids.collect::<krnl_store::rusqlite::Result<_>>()?)
    })?;
    for id in &stale {
        let done = ctx.write(|w| {
            // Checked again inside the transaction: an attachment may have claimed it since the scan.
            let shared = shared_workspace(w)?;
            let sql = format!("select exists(select 1 from _storage d where d.id = ?2 and {eligible})");
            let still: bool =
                w.conn().query_row(&sql, params![cutoff, id, shared], |row| row.get(0)).map_err(anyhow::Error::from)?;
            if !still {
                return Ok(false);
            }
            storage::delete(w, id)?;
            Ok(true)
        });
        match done {
            Ok(true) => released += 1,
            Ok(false) => {}
            Err(e) => tracing::error!("file sweep: could not release a file: {e}"),
        }
    }

    // 4. Upload links expire after an hour; their nonces are only needed for that long.
    ctx.write(|w| {
        w.conn()
            .execute("delete from fileUploadNonces where created < ?1", [now_ms() - NONCE_KEPT_MS])
            .map_err(anyhow::Error::from)?;
        Ok(())
    })?;
    // Steps 2 and 3 have no notes to work on here.
    Ok(json!({ "released": released, "objectsRemoved": 0, "intentsCleared": 0 }))
}

#[cfg(test)]
mod tests;
