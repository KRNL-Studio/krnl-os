//! Ports hub/convex/prosemirror.ts `liveDocument` over the editor rows krnl-import keeps in
//! `importedRows`, with the reads from @convex-dev/prosemirror-sync's component/lib.ts. A page
//! moves into `docUpdates` in the same write that removes its imported snapshots and deltas.

use anyhow::Context;
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{check_document, parse_document, CheckError};
use krnl_docs::pm::model::Node;
use krnl_docs::pm::step::Step;
use krnl_docs::pm::transform::Transform;
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{doc_content, str_of, Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("docContent:moveIn", Job::Mutation(move_in))];

const SNAPSHOTS: &str = "prosemirrorSync/snapshots";
const DELTAS: &str = "prosemirrorSync/deltas";
const BATCH: usize = 50;
// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:12 MAX_DELTA_FETCH.
const MAX_DELTA_FETCH: i64 = 100;

#[derive(Deserialize)]
struct Snapshot {
    version: i64,
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delta {
    version: i64,
    client_id: Value,
    steps: Vec<String>,
}

/// Moves in up to `BATCH` pages, in page id order, from the page after `after` (from the first when
/// it is left out, as the scheduler's runs at start and every five minutes leave it). A page it skips
/// keeps its rows, so the next periodic run tries it again; a run that found a whole batch hands on
/// to the next batch, after the last page it looked at, so skipped pages never hold the others up.
/// TS: hub/convex/prosemirror.ts:68 liveDocument, for each page.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let after = args.get("after").and_then(Value::as_str).unwrap_or("");
    let pages = {
        let mut stmt = w
            .conn()
            .prepare_cached(
                "select distinct json_extract(doc, '$.id') as page from importedRows
                 where tbl = ?1 and json_type(doc, '$.id') = 'text' and page > ?2 order by page limit ?3",
            )
            .map_err(anyhow::Error::from)?;
        let rows = stmt
            .query_map(params![SNAPSHOTS, after, BATCH as i64], |row| row.get::<_, String>(0))
            .map_err(anyhow::Error::from)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(anyhow::Error::from)?
    };
    for page_id in &pages {
        let Some(page) = w.get(Table::Docs, page_id)? else {
            tracing::warn!(page_id, "Imported document has no docs row");
            continue;
        };
        match doc_content::latest_version(w, page_id) {
            Ok(None) => {}
            Ok(Some(_)) => {
                tracing::warn!(page_id, "Imported document already has docUpdates rows");
                continue;
            }
            Err(error) => {
                tracing::warn!(page_id, %error, "Could not read existing document version");
                continue;
            }
        }
        let workspace_id = str_of(&page, "workspaceId");
        if let Err(error) = check_rows(w, page_id, workspace_id) {
            tracing::warn!(page_id, %error, "Imported document rows are invalid");
            continue;
        }
        let (doc, latest) = match live_document(w, page_id) {
            Ok(live) => live,
            Err(error) => {
                tracing::warn!(page_id, %error, "Could not rebuild imported document");
                continue;
            }
        };
        if !doc_content::round_trips(&doc) {
            tracing::warn!(page_id, "Imported document would not read back the same from Yjs");
            continue;
        }
        doc_content::write_content(w, page_id, workspace_id, None, &doc, latest)?;
        w.conn()
            .execute(
                "delete from importedRows where tbl in (?1, ?2) and json_extract(doc, '$.id') = ?3
                 and workspaceId = ?4",
                params![SNAPSHOTS, DELTAS, page_id, workspace_id],
            )
            .map_err(anyhow::Error::from)?;
    }
    if let (BATCH, Some(last)) = (pages.len(), pages.last()) {
        crate::scheduler::run_after(w, 0.0, "docContent:moveIn", json!({ "after": last }))?;
    }
    Ok(Value::Null)
}

// TS: hub/convex/prosemirror.ts:69 liveDocument reads component rows that have passed its schema.
// The import also checks workspace ownership and the core's non-negative integer versions.
fn check_rows(r: &Read, page_id: &str, workspace_id: &str) -> anyhow::Result<()> {
    let mut stmt = r.conn().prepare_cached(
        "select tbl, doc, workspaceId, id from importedRows
         where tbl in (?1, ?2) and json_extract(doc, '$.id') = ?3",
    )?;
    let rows = stmt.query_map(params![SNAPSHOTS, DELTAS, page_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?))
    })?;
    for row in rows {
        let (table, text, workspace, row_id) = row?;
        anyhow::ensure!(workspace == workspace_id, "Imported row {row_id} belongs to a different workspace");
        let version = if table == SNAPSHOTS {
            let snapshot: Snapshot =
                serde_json::from_str(&text).with_context(|| format!("Imported snapshot row {row_id} is invalid"))?;
            snapshot.version
        } else {
            let delta: Delta =
                serde_json::from_str(&text).with_context(|| format!("Imported delta row {row_id} is invalid"))?;
            anyhow::ensure!(
                delta.client_id.is_string() || delta.client_id.is_number(),
                "Imported delta row {row_id} has an invalid clientId"
            );
            delta.version
        };
        anyhow::ensure!(version >= 0, "Imported row {row_id} has a negative version");
    }
    Ok(())
}

// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:124 getSnapshot.
// TS: hub/convex/prosemirror.ts:69 liveDocument asks for the newest snapshot, without a version.
fn get_snapshot(r: &Read, page_id: &str) -> anyhow::Result<Option<Snapshot>> {
    let text = r
        .conn()
        .prepare_cached(
            "select doc from importedRows where tbl = ?1 and json_extract(doc, '$.id') = ?2
             order by json_extract(doc, '$.version') desc, created desc, id desc limit 1",
        )?
        .query_row(params![SNAPSHOTS, page_id], |row| row.get::<_, String>(0))
        .optional()?;
    Ok(text.map(|text| serde_json::from_str(&text)).transpose()?)
}

// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:55 latestVersion.
// TS: hub/convex/prosemirror.ts:72 liveDocument reads the latest delta, else the latest snapshot.
fn latest_version(r: &Read, page_id: &str) -> anyhow::Result<Option<i64>> {
    for table in [DELTAS, SNAPSHOTS] {
        let version = r
            .conn()
            .prepare_cached(
                "select json_extract(doc, '$.version') from importedRows
                 where tbl = ?1 and json_extract(doc, '$.id') = ?2
                 order by json_extract(doc, '$.version') desc, created desc, id desc limit 1",
            )?
            .query_row(params![table, page_id], |row| row.get(0))
            .optional()?;
        if version.is_some() {
            return Ok(version);
        }
    }
    Ok(None)
}

// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:112 stepsAndClientIds.
// TS: hub/convex/prosemirror.ts:76 liveDocument reads these flattened steps through getSteps.
fn steps_and_client_ids(deltas: Vec<Delta>) -> (Vec<String>, Vec<Value>) {
    let mut steps = Vec::new();
    let mut client_ids = Vec::new();
    for delta in deltas {
        for step in delta.steps {
            client_ids.push(delta.client_id.clone());
            steps.push(step);
        }
    }
    (steps, client_ids)
}

// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:155 fetchSteps.
// TS: hub/convex/prosemirror.ts:76 liveDocument calls getSteps without a targetVersion.
fn fetch_steps(r: &Read, page_id: &str, after_version: i64) -> anyhow::Result<(Vec<String>, Vec<Value>)> {
    let mut stmt = r.conn().prepare_cached(
        "select doc from importedRows where tbl = ?1 and json_extract(doc, '$.id') = ?2
         and json_extract(doc, '$.version') > ?3 order by json_extract(doc, '$.version'), created, id limit ?4",
    )?;
    // TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:161 fetchSteps.
    let rows =
        stmt.query_map(params![DELTAS, page_id, after_version, MAX_DELTA_FETCH], |row| row.get::<_, String>(0))?;
    let mut deltas: Vec<Delta> = Vec::new();
    for row in rows {
        deltas.push(serde_json::from_str(&row?)?);
    }
    if let Some(first_delta) = deltas.first_mut() {
        let start = first_delta.version - first_delta.steps.len() as i64;
        if start > after_version {
            anyhow::bail!("Missing steps {}...{}", after_version + 1, start);
        } else if start < after_version {
            // TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:178 fetchSteps.
            // Array.slice cuts only the first delta's covered steps.
            first_delta.steps.drain(..(after_version - start) as usize);
        }
    }
    Ok(steps_and_client_ids(deltas))
}

// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:219 getSteps.
// TS: hub/convex/prosemirror.ts:76 liveDocument. The returned version counts steps, not rows.
fn get_steps(r: &Read, page_id: &str, version: i64) -> anyhow::Result<(Vec<String>, Vec<Value>, i64)> {
    let (steps, client_ids) = fetch_steps(r, page_id, version)?;
    let next_version = version + steps.len() as i64;
    Ok((steps, client_ids, next_version))
}

// TS: hub/convex/prosemirror.ts:68 liveDocument.
fn live_document(r: &Read, page_id: &str) -> AppResult<(Node, i64)> {
    let snapshot = get_snapshot(r, page_id)?
        .ok_or_else(|| AppError::app("conflict", "Document is being initialized; try again"))?;
    let mut transform = Transform::new(parse_document(&snapshot.content)?);
    let latest = latest_version(r, page_id)?;
    let latest = latest
        .filter(|latest| *latest >= snapshot.version)
        .ok_or_else(|| AppError::app("conflict", "Document version is inconsistent"))?;
    let mut version = snapshot.version;
    while version < latest {
        let (steps, _, next_version) = get_steps(r, page_id, version)?;
        if steps.is_empty() || next_version <= version || next_version > latest {
            return Err(AppError::app("conflict", "Document steps are incomplete"));
        }
        // TS: hub/convex/prosemirror.ts:79 liveDocument. Live reads have no transformSteps batch limits.
        for step in steps {
            let mut json = serde_json::Deserializer::from_str(&step);
            json.disable_recursion_limit();
            let value = Value::deserialize(&mut json).map_err(anyhow::Error::from)?;
            json.end().map_err(anyhow::Error::from)?;
            transform.step(&Step::from_json(&value).map_err(anyhow::Error::new)?).map_err(anyhow::Error::new)?;
        }
        version = next_version;
    }
    // TS: hub/convex/prosemirror.ts:82 liveDocument. App errors pass through; an uncaught PM error stays internal.
    let doc = match check_document(transform.doc) {
        Ok(doc) => doc,
        Err(CheckError::App(error)) => return Err(error),
        Err(CheckError::Pm(error)) => return Err(AppError::Internal(anyhow::Error::new(error))),
    };
    Ok((doc, version))
}

#[cfg(test)]
mod tests;
