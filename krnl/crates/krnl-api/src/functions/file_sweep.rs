//! The file sweep today's `/api/jobs` runs on its cron (hub/server/files.ts:234 `sweepFiles`), as far as
//! this device has its parts: stored files nothing claims a day after they were made (step 1), and the
//! nonces of single-use upload links (step 4). Steps 2 and 3 there work on `file_blobs`, its notes of R2
//! objects to remove; this device keeps every file's bytes in its own database (`fileChunks`), deleted in
//! the same write as their metadata, so it keeps no such notes (krnl/DECISIONS.md, 20 Nov 2026).

use krnl_core::AppResult;
use krnl_store::rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::files_access::MEDIA_TABLES;
use super::{now_ms, Job, Jobs};
use crate::rpc::ActionCtx;
use crate::storage::{self, ORPHAN_AFTER_MS};

pub const JOBS: Jobs = &[("files:sweep", Job::Action(sweep))];

/// The most unclaimed files one run releases. TS: files.ts:234 `batch = 50`
const BATCH: i64 = 50;
/// How long an upload link's nonce is kept. TS: files.ts:279 `interval '2 hours'`
const NONCE_KEPT_MS: f64 = 2.0 * 60.0 * 60_000.0;

/// No attachment, board image or issue screenshot names the file `d` as its `storageId`.
/// TS: files.ts:236 `unclaimed`
fn unclaimed() -> String {
    MEDIA_TABLES
        .map(|t| format!("not exists (select 1 from {t} m where m.ix_storageId_t = 4 and m.ix_storageId_v = d.id)"))
        .join(" and ")
}

// TS: hub/server/files.ts:234 sweepFiles
fn sweep(ctx: &ActionCtx, _: Value) -> AppResult<Value> {
    let cutoff = now_ms() - ORPHAN_AFTER_MS as f64;
    let unclaimed = unclaimed();
    let mut released = 0;

    // 1. Metadata nothing claims (no attachment, no board image) and older than a day.
    let stale: Vec<String> = ctx.app.store.read(|r| {
        let sql =
            format!("select d.id from _storage d where d.created < ?1 and {unclaimed} order by d.created limit ?2");
        let mut stmt = r.conn().prepare(&sql)?;
        let ids = stmt.query_map(params![cutoff, BATCH], |row| row.get(0))?;
        Ok(ids.collect::<krnl_store::rusqlite::Result<_>>()?)
    })?;
    for id in &stale {
        let done = ctx.write(|w| {
            // Checked again inside the transaction: an attachment may have claimed it since the scan.
            let sql = format!("select 1 from _storage d where d.id = ?1 and {unclaimed}");
            let still: Option<i64> =
                w.conn().query_row(&sql, [id], |row| row.get(0)).optional().map_err(anyhow::Error::from)?;
            if still.is_none() {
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
