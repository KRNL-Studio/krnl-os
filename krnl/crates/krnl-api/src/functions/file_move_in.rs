//! Moving in, for files (KOB-181): the attachments krnl-import kept aside before the core stored them.
//! Each is a `_storage` row in `importedRows` with its bytes in `importedFiles`, and the media rows that
//! claim it (`docMedia`, `boardMedia`, `issueMedia`) are kept beside it. This moves each file into file
//! storage's own tables whole, in one write: its bytes into `fileChunks` under a path made from its id, and
//! its `_storage` row and every claim with the ids and creation times they came with, through the change log
//! (`Write::insert_moved`), as database_move_in.rs moves databases. After that an imported attachment is
//! an ordinary file, and everything that reads files (`filesAccess:read`, `boards:media`, an agent's
//! `file_read`, `exports:fileLinks`, detach, purge) treats it as today's backend does.
//!
//! The bytes are on this device and counted for the workspace already (`importedFiles`). Moving them is
//! not an upload, so nothing is reserved (D10).
//!
//! A file stays kept, and the next one moves, when its bytes or its row do not read, it is here already
//! with bytes of its own, or one of its claims does not read, is here already or names a page, issue or board that is not here
//! (purging that removes the kept claims under it). A board image whose name the board has already, added
//! again after the import, is dropped as `boards:addMedia` drops a second upload of it, and so is its file
//! when nothing else claims it (TS: hub/convex/boards.ts:330). A claim whose file the export reported
//! missing has no kept file, so it stays kept, with no link, as it is today. A file nothing claims moves
//! in too, and waits for the sweep (hub/server/files.ts:234 `sweepFiles`).
//!
//! Every device that imports the same export moves a file in under the same path (`path_of`), so the row
//! sync keeps names bytes each of them has. A file another device moved in can reach this one by sync
//! before this device moves its own copy: its row is here then, with no bytes under its key, and the kept
//! bytes are copied there. Kept claims stay until their live counterparts arrive.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use krnl_core::{id::is_id_of, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension, ToSql};
use krnl_store::{kept_field, Doc, Index, Order, Write};
use serde_json::{json, Value};

use super::files_access::MEDIA_TABLES;
use super::prosemirror::take_rows;
use super::{Job, Jobs};
use crate::{storage, App};

pub const JOBS: Jobs = &[("files:moveIn", Job::Mutation(move_in))];

/// How many kept files one run looks at, and about how many bytes it copies, before it hands on to the
/// next run.
const FILES: usize = 20;
const BYTES: u64 = 64 * 1024 * 1024;

/// The kept files this process has said stay kept. A file that cannot move is looked at again on every
/// run, so it is told at `warn` once, then at `debug`.
static TOLD: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// A kept file's row in `importedFiles`, without its bytes.
struct Stored {
    workspace_id: String,
    content_type: Option<String>,
    size: i64,
    sha256: String,
}

/// A kept claim, as it moves in.
struct Claim {
    table: Table,
    id: String,
    created: f64,
    doc: Doc,
}

/// Moves kept files in, each whole, in id order from the one after `after` (from the first when it is
/// left out, as the scheduler's runs at start and every five minutes leave it). A run stops after
/// `FILES` files, or once it has copied `BYTES`, and hands on to the next, after the last it looked at.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let after = args.get("after").and_then(Value::as_str).unwrap_or("");
    let files = kept(
        w,
        "select id, tbl, created, doc from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
        params![Table::Storage.name(), after, FILES as i64],
    )?;
    let mut copied = 0;
    for (n, (id, _, created, doc)) in files.iter().enumerate() {
        copied += move_one(w, id, *created, doc)?;
        if n + 1 == FILES || copied >= BYTES {
            crate::scheduler::run_after(w, 0.0, "files:moveIn", json!({ "after": id }))?;
            break;
        }
    }
    Ok(Value::Null)
}

/// Moves one kept file in, with every claim. Returns how many bytes it copied: none when it stays kept.
pub(crate) fn move_one(w: &Write, id: &str, created: f64, doc: &str) -> AppResult<u64> {
    let stays = |why: &str| {
        if TOLD.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_owned()) {
            tracing::warn!(id, why, "Kept file stays kept");
        } else {
            tracing::debug!(id, why, "Kept file stays kept");
        }
        Ok(0)
    };
    if !is_id_of(id, Table::Storage) {
        return stays("it has an id of another table");
    }
    let stored = stored(w, id)?;
    if let Some(row) = w.get(Table::Storage, id)? {
        // Moved in on another device, and here by sync first: its bytes go where its row says.
        let field = |f: &str| row.get(f).and_then(Value::as_str);
        let Some(key) = field("key").or_else(|| field("path")) else { return stays("its key is not here") };
        let has_bytes: bool = w
            .conn()
            .query_row("select exists(select 1 from fileChunks where id = ?1 and n = 0)", [key], |r| r.get(0))
            .map_err(anyhow::Error::from)?
            || storage::remote_object(w, key)?.is_some();
        match (stored, has_bytes) {
            (Some(stored), false) => {
                let Ok(size) = u64::try_from(stored.size) else { return stays("its size does not read") };
                storage::copy_imported(w, id, size, key)?;
                finish_synced_claims(w, id)?;
                w.conn().execute("delete from importedFiles where id = ?1", [id]).map_err(anyhow::Error::from)?;
                return Ok(size);
            }
            (None, true) => {
                finish_synced_claims(w, id)?;
                return Ok(0);
            }
            _ => return stays("it is here already, or its bytes are not here"),
        }
    }
    if w.moved_in_already(id)? {
        return stays("it was here already");
    }
    let Some(stored) = stored else { return stays("its bytes are not here") };
    let Ok(size) = u64::try_from(stored.size) else { return stays("its size does not read") };
    let Ok(mut meta) = serde_json::from_str::<Doc>(doc) else { return stays("its fields do not read") };
    let [a, b, c] = MEDIA_TABLES;
    let mut claims = Vec::new();
    for (claim_id, tbl, claim_created, claim_doc) in kept(w, &claims_sql(), params![a, b, c, id])? {
        let (table, parent, field) = match tbl.as_str() {
            "docMedia" => (Table::DocMedia, Table::Docs, "docId"),
            "issueMedia" => (Table::IssueMedia, Table::Issues, "issueId"),
            _ => (Table::BoardMedia, Table::Boards, "boardId"),
        };
        let Ok(fields) = serde_json::from_str::<Doc>(&claim_doc) else { return stays("a claim's fields do not read") };
        if !is_id_of(&claim_id, table) || w.moved_in_already(&claim_id)? {
            return stays("a claim is here already, or has an id of another table");
        }
        // Board media has no workspace field. Its import stamp identifies the board's workspace.
        let workspace: String = w
            .conn()
            .query_row("select workspaceId from importedRows where id = ?1", [&claim_id], |row| row.get(0))
            .map_err(anyhow::Error::from)?;
        let home = w.get(parent, fields.get(field).and_then(Value::as_str).unwrap_or_default())?;
        if (table.in_workspace() && fields.get("workspaceId").and_then(Value::as_str) != Some(&workspace))
            || home.is_none_or(|home| home.get("workspaceId").and_then(Value::as_str) != Some(&workspace))
        {
            return stays("a claim's page, issue or board is not in its workspace");
        }
        claims.push(Claim { table, id: claim_id, created: claim_created, doc: fields });
    }

    // A board image the board has already, by name. TS: hub/convex/boards.ts:329-330
    let by_name = Index::get(Table::BoardMedia, "by_boardId_and_name")?;
    let claimed = !claims.is_empty();
    let mut moving = Vec::new();
    for claim in claims {
        if claim.table == Table::BoardMedia {
            let field = |f: &str| claim.doc.get(f).cloned().unwrap_or(Value::Null);
            let range = by_name.eq("boardId", field("boardId")).eq("name", field("name"));
            if !take_rows(w.walk(&range, Order::Asc, None)?, 1).is_empty() {
                drop_kept(w, &claim.id, claim.table.name())?;
                continue;
            }
        }
        moving.push(claim);
    }
    if claimed && moving.is_empty() {
        drop_kept(w, id, Table::Storage.name())?;
        w.conn().execute("delete from importedFiles where id = ?1", [id]).map_err(anyhow::Error::from)?;
        return Ok(0);
    }

    let path = path_of(id);
    meta.insert("store".into(), json!("postgres"));
    meta.insert("path".into(), json!(path));
    meta.insert("key".into(), json!(path));
    if blank(meta.get("workspaceId")) {
        meta.insert("workspaceId".into(), json!(stored.workspace_id));
    }
    if blank(meta.get("size")) {
        meta.insert("size".into(), json!(size));
    }
    if blank(meta.get("sha256")) {
        meta.insert("sha256".into(), json!(stored.sha256));
    }
    if let Some(content_type) = stored.content_type.filter(|t| !t.is_empty() && blank(meta.get("contentType"))) {
        meta.insert("contentType".into(), json!(content_type));
    }
    storage::promote_imported(w, id, size, &path, created, meta)?;
    for claim in moving {
        w.insert_moved(claim.table, &claim.id, claim.created, claim.doc)?;
        drop_kept(w, &claim.id, claim.table.name())?;
    }
    drop_kept(w, id, Table::Storage.name())?;
    w.conn().execute("delete from importedFiles where id = ?1", [id]).map_err(anyhow::Error::from)?;
    Ok(size)
}

/// Where a moved-in file's bytes go: the same on every device that imports it (krnl/DECISIONS.md, D10).
fn path_of(id: &str) -> String {
    format!("imported-{id}")
}

/// Keep each claim until its live row claims this file, and keep the file marker so the job revisits it.
fn finish_synced_claims(w: &Write, id: &str) -> AppResult<()> {
    let [a, b, c] = MEDIA_TABLES;
    let mut waiting = false;
    for (claim_id, tbl, ..) in kept(w, &claims_sql(), params![a, b, c, id])? {
        // claims_sql restricts tbl to the three media tables.
        let sql =
            format!("select exists(select 1 from {tbl} where id = ?1 and ix_storageId_t = 4 and ix_storageId_v = ?2)");
        let here: bool = w.conn().query_row(&sql, params![claim_id, id], |r| r.get(0)).map_err(anyhow::Error::from)?;
        if here {
            drop_kept(w, &claim_id, &tbl)?;
        } else {
            waiting = true;
        }
    }
    if !waiting {
        drop_kept(w, id, Table::Storage.name())?;
    }
    Ok(())
}

/// A field that is missing, null or empty.
fn blank(v: Option<&Value>) -> bool {
    v.is_none_or(|v| v.is_null() || v.as_str() == Some(""))
}

/// A kept file's row in `importedFiles`, when it has one.
fn stored(w: &Write, id: &str) -> AppResult<Option<Stored>> {
    let row = w
        .conn()
        .query_row("select workspaceId, contentType, size, sha256 from importedFiles where id = ?1", [id], |r| {
            Ok(Stored { workspace_id: r.get(0)?, content_type: r.get(1)?, size: r.get(2)?, sha256: r.get(3)? })
        })
        .optional()
        .map_err(anyhow::Error::from)?;
    Ok(row)
}

/// Every kept claim of file `?4`, in any workspace, as purge.rs's `kept_claim_sql` finds one: through the
/// `storageId` index, and only where the field is a text.
fn claims_sql() -> String {
    format!(
        "select id, tbl, created, doc from importedRows where tbl in (?1, ?2, ?3) and {} = ?4
         and case when json_valid(doc) then case when json_type(doc, '$.storageId') = 'text'
         then json_extract(doc, '$.storageId') end end = ?4 order by id",
        kept_field("storageId")
    )
}

fn drop_kept(w: &Write, id: &str, table: &str) -> AppResult<()> {
    w.conn()
        .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, table])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

fn kept(w: &Write, sql: &str, args: &[&dyn ToSql]) -> AppResult<Vec<(String, String, f64, String)>> {
    let mut stmt = w.conn().prepare_cached(sql).map_err(anyhow::Error::from)?;
    let rows = stmt
        .query_map(args, |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
        .map_err(anyhow::Error::from)?;
    Ok(rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?)
}

#[cfg(test)]
mod tests;
