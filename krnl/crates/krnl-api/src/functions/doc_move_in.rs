//! Ports hub/convex/prosemirror.ts `liveDocument` over the editor rows krnl-import keeps in
//! `importedRows`, with the reads from @convex-dev/prosemirror-sync's component/lib.ts. A page
//! moves into `docUpdates` in the same write that removes its imported snapshots and deltas.

use anyhow::Context;
use base64::Engine;
use krnl_core::sync_types::{ImportOrigin, RowOrigin, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{check_document, parse_document, CheckError};
use krnl_docs::pm::model::Node;
use krnl_docs::pm::step::Step;
use krnl_docs::pm::transform::Transform;
use krnl_docs::yjs::{Mapping, YDoc};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::{kept_field, Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{doc_content, fields, str_of, Job, Jobs};
use crate::App;

#[path = "doc_projection.rs"]
pub(crate) mod doc_projection;

pub const JOBS: Jobs = &[("docContent:moveIn", Job::Mutation(move_in))];

const SNAPSHOTS: &str = "prosemirrorSync/snapshots";
const DELTAS: &str = "prosemirrorSync/deltas";
const BATCH: usize = 50;
// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:12 MAX_DELTA_FETCH.
const MAX_DELTA_FETCH: i64 = 100;

#[derive(Deserialize)]
struct Snapshot {
    #[serde(deserialize_with = "version")]
    version: i64,
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delta {
    #[serde(deserialize_with = "version")]
    version: i64,
    client_id: Value,
    steps: Vec<String>,
}

/// The largest whole number a JavaScript number holds exactly (Number.MAX_SAFE_INTEGER).
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// A row's version: a JSON number with no fraction, so 2 and 2.0 alike, as today's backend reads
/// either the same. A boolean, a string or a fraction (KOB-366) is refused.
fn version<'de, D: serde::Deserializer<'de>>(de: D) -> Result<i64, D::Error> {
    let number = serde_json::Number::deserialize(de)?;
    if let Some(n) = number.as_i64() {
        return Ok(n);
    }
    match number.as_f64() {
        Some(n) if n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER => Ok(n as i64),
        _ => Err(serde::de::Error::custom(format!("version {number} is not a whole number"))),
    }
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
        if let Err(error) = w.sync_atomic(|| Ok(move_in_page(w, page_id)?)) {
            tracing::warn!(page_id, %error, "Could not move in imported document");
        }
    }
    if let (BATCH, Some(last)) = (pages.len(), pages.last()) {
        crate::scheduler::run_after(w, 0.0, "docContent:moveIn", json!({ "after": last }))?;
    }
    Ok(Value::Null)
}

fn move_in_page(w: &Write, page_id: &str) -> AppResult<()> {
    let Some(page) = w.get(Table::Docs, page_id)? else {
        tracing::warn!(page_id, "Imported document has no docs row");
        return Ok(());
    };
    let workspace_id = str_of(&page, "workspaceId");
    let shared = doc_content::active_sync_manifest(w)?.filter(|manifest| manifest.workspace.id() == workspace_id);
    let seed = match shared {
        None => None,
        Some(manifest) => {
            let Some(origin) = manifest.import else {
                tracing::warn!(page_id, "Shared kept editor rows need a verified import origin");
                return Ok(());
            };
            if !has_import_origin(w, Table::Docs, page_id, &origin)? {
                tracing::warn!(page_id, "Shared page does not match the kept editor rows' import origin");
                return Ok(());
            }
            Some(Seed::new(origin, page_id)?)
        }
    };
    // The raw existence check counts damaged rows too. Only a received seed from the same
    // origin is allowed to coexist with kept editor rows.
    let existing = has_doc_updates(w, page_id)?;
    if existing && seed.is_none() {
        tracing::warn!(page_id, "Imported document already has unrelated docUpdates rows");
        return Ok(());
    }
    if let Err(error) = check_rows(w, page_id, workspace_id) {
        tracing::warn!(page_id, %error, "Imported document rows are invalid");
        return Ok(());
    }
    let (doc, latest) = match live_document(w, page_id, workspace_id) {
        Ok(live) => live,
        Err(error) => {
            tracing::warn!(page_id, %error, "Could not rebuild imported document");
            return Ok(());
        }
    };
    if !doc_content::round_trips(&doc) {
        tracing::warn!(page_id, "Imported document would not read back the same from Yjs");
        return Ok(());
    }
    let received = if existing {
        let seed = seed.as_ref().expect("shared import");
        let received = matching_seed(w, page_id, seed, &doc, latest)?;
        if received.is_none() {
            tracing::warn!(page_id, "Received editor seed does not match its kept content");
            return Ok(());
        }
        received
    } else {
        None
    };
    let projected = match (seed, received) {
        (Some(_), Some(())) => {
            doc_content::live_content(w, page_id)?
                .ok_or_else(|| AppError::app("conflict", "Imported editor seed is unavailable"))?
                .doc
        }
        (Some(seed), None) => {
            // The baseline source publishes the one canonical update. Yjs internally
            // iterates hash maps when assigning item clocks and encoding rich content.
            if !baseline_source(w)? || w.moved_in_already(&seed.id)? {
                return Ok(());
            }
            seed.insert(w, &page, &doc, latest)?;
            doc
        }
        (None, _) => {
            doc_content::write_content(w, page_id, workspace_id, None, &doc, latest)?;
            doc
        }
    };
    doc_projection::project(w, page_id, &projected)?;
    let page = kept_field("id");
    w.conn()
        .execute(
            &format!("delete from importedRows where tbl in (?1, ?2) and {page} = ?3 and workspaceId = ?4"),
            params![SNAPSHOTS, DELTAS, page_id, workspace_id],
        )
        .map_err(anyhow::Error::from)?;
    Ok(())
}

fn matching_seed(r: &Read, page: &str, seed: &Seed, doc: &Node, version: i64) -> AppResult<Option<()>> {
    if let Some(row) = r.get(Table::DocUpdates, &seed.id)? {
        return Ok((row.get("docId").and_then(Value::as_str) == Some(page)
            && row.get("importSeed") == Some(&seed.marker(doc, version))
            && has_import_origin(r, Table::DocUpdates, &seed.id, &seed.origin)?)
        .then_some(()));
    }
    // A standalone move-in used a random ID. The authenticated baseline must identify
    // its snapshot as from this import, and the update itself must prove the kept content.
    let Some((row, initial)) = doc_content::initial_content(r, page)? else { return Ok(None) };
    let matched = row.get("stepJson").is_none()
        && row.get("syncStep").is_none()
        && has_import_origin(r, Table::DocUpdates, str_of(&row, "_id"), &seed.origin)?
        && initial.version == version
        && initial.doc.to_json_string() == doc.to_json_string();
    Ok(matched.then_some(()))
}

/// H2 can replace the source lookup with the verified baseline publisher from signed policy.
fn baseline_source(r: &Read) -> AppResult<bool> {
    Ok(r.conn()
        .prepare_cached("select source_head is not null from sync_baseline_v2 where singleton = 1")
        .and_then(|mut query| query.query_row([], |row| row.get(0)))
        .map_err(anyhow::Error::from)?)
}

fn has_import_origin(r: &Read, table: Table, id: &str, origin: &ImportOrigin) -> AppResult<bool> {
    let row = TypedRowId::new(table, id.to_owned())?;
    Ok(matches!(r.sync_row_state_v2(&row)?, SyncRowStateV2::Live(RowOrigin::Imported(found)) if &found == origin))
}

struct Seed {
    id: String,
    identity: [u8; 32],
    origin: ImportOrigin,
}

impl Seed {
    fn new(origin: ImportOrigin, page: &str) -> AppResult<Self> {
        let mut digest = Sha256::new();
        digest.update(b"krnl-doc-import-seed-v1\0");
        digest.update(serde_json::to_vec(&(&origin, page))?);
        let identity: [u8; 32] = digest.finalize().into();
        Ok(Self { id: seed_row_id(&identity), identity, origin })
    }

    fn marker(&self, doc: &Node, version: i64) -> Value {
        let mut hash = Sha256::new();
        hash.update(version.to_be_bytes());
        hash.update(doc.to_json_string().as_bytes());
        json!({ "format": 1, "identity": hex::encode(self.identity), "contentHash": hex::encode(hash.finalize()) })
    }

    fn insert(self, w: &Write, page: &Doc, doc: &Node, version: i64) -> AppResult<()> {
        let client = u64::from_be_bytes(self.identity[16..24].try_into().expect("eight-byte slice")) & ((1 << 53) - 1);
        let ydoc = YDoc::new(client);
        let update = ydoc.write(doc, &mut Mapping::default());
        let update = base64::engine::general_purpose::STANDARD.encode(update);
        let created = page
            .get("_creationTime")
            .and_then(Value::as_f64)
            .ok_or_else(|| anyhow::anyhow!("Imported page has no creation time"))?;
        w.insert_moved_with_origin(
            Table::DocUpdates,
            &self.id,
            created,
            fields(json!({
                "docId": page["_id"], "workspaceId": page["workspaceId"], "update": update,
                "steps": version, "importSeed": self.marker(doc, version),
            })),
            self.origin,
        )?;
        Ok(())
    }
}

/// The store's typed ID layout, with the first 128 bits of the seed commitment in its ID payload.
/// krnl-core/src/id.rs has the matching table varint, Fletcher footer and base32 alphabet.
fn seed_row_id(identity: &[u8; 32]) -> String {
    const BASE32: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let mut number = Table::DocUpdates.number();
    let mut bytes = Vec::new();
    while number >= 128 {
        bytes.push(number as u8 | 128);
        number >>= 7;
    }
    bytes.push(number as u8);
    bytes.extend_from_slice(&identity[..16]);
    let (a, b) = bytes.iter().fold((0u16, 0u16), |(a, b), &byte| {
        let a = (a + u16::from(byte)) % 255;
        (a, (b + a) % 255)
    });
    bytes.extend([a as u8, b as u8]);
    let mut pending = 0;
    let mut bits = (5 - bytes.len() * 8 % 5) % 5;
    let mut id = String::new();
    for byte in bytes {
        pending = (pending << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            id.push(char::from(BASE32[((pending >> bits) & 31) as usize]));
        }
        pending &= (1 << bits) - 1;
    }
    id
}

/// Whether the page has any `docUpdates` row, read from the table's `by_docId` index columns
/// (krnl-store schema/docs.rs), so a row the store cannot load as a document still counts. Once
/// KOB-382 makes the store's walk fail on such a row instead of ending there, this can go back to
/// doc_content::latest_version.
fn has_doc_updates(r: &Read, page_id: &str) -> anyhow::Result<bool> {
    Ok(r.conn()
        .prepare_cached("select exists (select 1 from docUpdates where ix_docId_t = 4 and ix_docId_v = ?1)")?
        .query_row(params![page_id], |row| row.get(0))?)
}

// TS: hub/convex/prosemirror.ts:69 liveDocument reads component rows that have passed its schema.
// Only the page's workspace's rows are read, here and below: rows another workspace's import left
// under the same page id are never used, changed or deleted. This checks the core's non-negative
// whole-number versions.
fn check_rows(r: &Read, page_id: &str, workspace_id: &str) -> anyhow::Result<()> {
    // Match the kept-row ID index in every per-page query. Scanning the workspace's editor rows
    // for each page keeps the single writer busy for much longer during a large import.
    let page = kept_field("id");
    let mut stmt = r.conn().prepare_cached(&format!(
        "select tbl, doc, id from importedRows
         where tbl in (?1, ?2) and {page} = ?3 and workspaceId = ?4",
    ))?;
    let rows = stmt.query_map(params![SNAPSHOTS, DELTAS, page_id, workspace_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
    })?;
    for row in rows {
        let (table, text, row_id) = row?;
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
fn get_snapshot(r: &Read, page_id: &str, workspace_id: &str) -> anyhow::Result<Option<Snapshot>> {
    let page = kept_field("id");
    let text = r
        .conn()
        .prepare_cached(&format!(
            "select doc from importedRows where tbl = ?1 and {page} = ?2 and workspaceId = ?3
             order by json_extract(doc, '$.version') desc, created desc, id desc limit 1",
        ))?
        .query_row(params![SNAPSHOTS, page_id, workspace_id], |row| row.get::<_, String>(0))
        .optional()?;
    Ok(text.map(|text| serde_json::from_str(&text)).transpose()?)
}

// TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:55 latestVersion.
// TS: hub/convex/prosemirror.ts:72 liveDocument reads the latest delta, else the latest snapshot.
// check_rows has made every version a whole number, so one stored as 2.0 is read as 2.
fn latest_version(r: &Read, page_id: &str, workspace_id: &str) -> anyhow::Result<Option<i64>> {
    let page = kept_field("id");
    let mut stmt = r.conn().prepare_cached(&format!(
        "select cast(json_extract(doc, '$.version') as integer) from importedRows
         where tbl = ?1 and {page} = ?2 and workspaceId = ?3
         order by json_extract(doc, '$.version') desc, created desc, id desc limit 1",
    ))?;
    for table in [DELTAS, SNAPSHOTS] {
        let version = stmt.query_row(params![table, page_id, workspace_id], |row| row.get(0)).optional()?;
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
fn fetch_steps(
    r: &Read,
    page_id: &str,
    workspace_id: &str,
    after_version: i64,
) -> anyhow::Result<(Vec<String>, Vec<Value>)> {
    let page = kept_field("id");
    let mut stmt = r.conn().prepare_cached(&format!(
        "select doc from importedRows where tbl = ?1 and {page} = ?2 and workspaceId = ?3
         and json_extract(doc, '$.version') > ?4 order by json_extract(doc, '$.version'), created, id limit ?5",
    ))?;
    // TS: hub/node_modules/@convex-dev/prosemirror-sync/src/component/lib.ts:161 fetchSteps.
    let rows = stmt.query_map(params![DELTAS, page_id, workspace_id, after_version, MAX_DELTA_FETCH], |row| {
        row.get::<_, String>(0)
    })?;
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
fn get_steps(
    r: &Read,
    page_id: &str,
    workspace_id: &str,
    version: i64,
) -> anyhow::Result<(Vec<String>, Vec<Value>, i64)> {
    let (steps, client_ids) = fetch_steps(r, page_id, workspace_id, version)?;
    let next_version = version + steps.len() as i64;
    Ok((steps, client_ids, next_version))
}

// TS: hub/convex/prosemirror.ts:68 liveDocument.
fn live_document(r: &Read, page_id: &str, workspace_id: &str) -> AppResult<(Node, i64)> {
    let snapshot = get_snapshot(r, page_id, workspace_id)?
        .ok_or_else(|| AppError::app("conflict", "Document is being initialized; try again"))?;
    let mut transform = Transform::new(parse_document(&snapshot.content)?);
    let latest = latest_version(r, page_id, workspace_id)?;
    let latest = latest
        .filter(|latest| *latest >= snapshot.version)
        .ok_or_else(|| AppError::app("conflict", "Document version is inconsistent"))?;
    let mut version = snapshot.version;
    while version < latest {
        let (steps, _, next_version) = get_steps(r, page_id, workspace_id, version)?;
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
