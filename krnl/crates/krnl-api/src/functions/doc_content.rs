//! A page's content on this device, held as Yjs data (krnl-docs `yjs`). Today's backend keeps it
//! in the prosemirror-sync component, as a snapshot and the steps accepted after it. Here each
//! accepted change is one `docUpdates` row, written once and never changed: the Yjs update it made
//! (`update`, in base64) and how many ProseMirror steps today counts for it (`steps`). Two devices
//! holding the same rows read the same page, in whatever order the rows reached them.
//!
//! The page's version, which today's `baseVersion` guards compare, is the sum of `steps` over its
//! rows: today's first snapshot is version 1 and each accepted step adds one, so one device counts
//! exactly as today does. Two devices that both changed a page offline each count their own steps
//! until they hold each other's rows; from then on they agree.
//!
//! What the component's functions become here:
//! - `getSnapshot` (to rebuild the live page, or the editor's first load): `live_content`, or
//!   `content_through` for a snapshot older than the live page.
//! - `getSteps`: `steps_after`. A row written from steps (typing, or an agent's write) also keeps
//!   them as sent (`stepJson`) and whose they were (`clientId`), as the component's `deltas` do.
//! - `latestVersion`: `latest_version`.
//! - `submitSnapshot` for a page's first content: `write_content`. `submitSteps`: `write_steps`.
//! - `submitSnapshot` and `deleteSteps` after a change (prosemirror.ts `snapshot`): nothing is
//!   written. They only bound how many steps a load replays; here every load reads every row.
//!   Merging old rows into one is a follow-up, and needs care once rows sync between devices.
//!   What deleteSteps hides from `getSteps` is worked out when it reads (`deltas`).

use base64::Engine;
use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{check_document, CheckError};
use krnl_docs::pm::model::Node;
use krnl_docs::yjs::{Mapping, YDoc};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::fields;
use super::js::js_number_text;

/// The live page: its document, its version, and the Yjs state it was read from, which a write in
/// the same transaction changes.
pub(crate) struct Live {
    pub doc: Node,
    pub version: i64,
    ydoc: YDoc,
    mapping: Mapping,
}

/// A client id for this load's Yjs edits. Yjs takes a fresh random one for each load, so two
/// devices, or two loads on one device, never make updates under the same id.
fn client_id() -> u64 {
    rand::random::<u64>() & ((1u64 << 53) - 1)
}

fn broken(doc_id: &str, what: impl std::fmt::Display) -> AppError {
    AppError::Internal(anyhow::anyhow!("docUpdates of {doc_id}: {what}"))
}

/// The page's rows, oldest first. These are the access model's own reads: the caller has already
/// checked who may read the page.
fn rows(r: &Read, doc_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", doc_id);
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let all = r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX);
    Ok(all.into_iter().map(Visible::into_inner).collect())
}

fn steps_of(doc_id: &str, row: &Doc) -> AppResult<i64> {
    row.get("steps").and_then(Value::as_i64).filter(|n| *n >= 0).ok_or_else(|| broken(doc_id, "a row without steps"))
}

/// TS: the component's `latestVersion`: the page's version, or None when it has no content yet.
pub(crate) fn latest_version(r: &Read, doc_id: &str) -> AppResult<Option<i64>> {
    let rows = rows(r, doc_id)?;
    if rows.is_empty() {
        return Ok(None);
    }
    rows.iter().map(|row| steps_of(doc_id, row)).sum::<AppResult<i64>>().map(Some)
}

/// TS: prosemirror.ts:66 liveDocument, reading the rows instead of a snapshot and its steps. None
/// when the page has no content yet, where today's snapshot has `content === null`.
pub(crate) fn live_content(r: &Read, doc_id: &str) -> AppResult<Option<Live>> {
    let rows = rows(r, doc_id)?;
    if rows.is_empty() {
        return Ok(None);
    }
    load(doc_id, &rows).map(Some)
}

/// The page as the rows up to and including the last one whose version is at most `version` made
/// it: what a snapshot taken at that version holds. None when even the first row ends past it.
pub(crate) fn content_through(r: &Read, doc_id: &str, version: f64) -> AppResult<Option<Live>> {
    let rows = rows(r, doc_id)?;
    let mut end = 0i64;
    let mut kept = 0;
    for row in &rows {
        end += steps_of(doc_id, row)?;
        if end as f64 > version {
            break;
        }
        kept += 1;
    }
    if kept == 0 {
        return Ok(None);
    }
    load(doc_id, &rows[..kept]).map(Some)
}

/// The version the page's first row brought it to: today's original snapshot, which pruning keeps
/// (the component's submitSnapshot deletes older snapshots "except the original one").
pub(crate) fn first_version(r: &Read, doc_id: &str) -> AppResult<Option<i64>> {
    rows(r, doc_id)?.first().map(|row| steps_of(doc_id, row)).transpose()
}

fn load(doc_id: &str, rows: &[Doc]) -> AppResult<Live> {
    let engine = base64::engine::general_purpose::STANDARD;
    let mut updates = Vec::with_capacity(rows.len());
    let mut version = 0i64;
    for row in rows {
        let text =
            row.get("update").and_then(Value::as_str).ok_or_else(|| broken(doc_id, "a row without an update"))?;
        updates.push(engine.decode(text).map_err(|e| broken(doc_id, e))?);
        version += steps_of(doc_id, row)?;
    }
    let refs: Vec<&[u8]> = updates.iter().map(Vec::as_slice).collect();
    let ydoc = YDoc::load(client_id(), &refs).map_err(|e| broken(doc_id, e))?;
    // review-310 finding 2: a row that builds on one this device lacks (once rows sync) is not in
    // the document yet, but its steps are counted. Reading it would hand out a version the content
    // does not have, and a write on it would drop that row's change. Until the missing row comes,
    // the page is not ready, as today's is before its first snapshot.
    if !ydoc.complete() {
        return Err(AppError::app("conflict", "Document is being initialized; try again"));
    }
    let read = ydoc.read();
    // TS: prosemirror.ts:79 checkDocument(transform.doc). A RangeError there is a server error.
    let doc = match check_document(read.doc) {
        Ok(doc) => doc,
        Err(CheckError::App(e)) => return Err(e),
        Err(CheckError::Pm(e)) => return Err(AppError::Internal(anyhow::Error::new(e))),
    };
    Ok(Live { doc, version, ydoc, mapping: read.mapping })
}

/// TS: prosemirror.ts:222 STEP_RETENTION_MS. Accepted steps are kept this long after the snapshot
/// that includes them.
pub(crate) const STEP_RETENTION_MS: f64 = 14.0 * 24.0 * 3_600_000.0;

/// TS: the component's MAX_DELTA_FETCH, in @convex-dev/prosemirror-sync 0.2.6 src/component/lib.ts:12.
const MAX_DELTA_FETCH: usize = 100;

/// One accepted change's ProseMirror steps as the editor or an agent write sent them, read from a
/// row: the component's `deltas` row. `end` is the page's version once they are applied.
struct Delta {
    end: i64,
    steps: Vec<String>,
    client_id: Value,
}

/// The rows that are today's `deltas`: those that hold their steps (`stepJson` and `clientId`). A
/// row without them is a snapshot (the page's first content, or a page moved in from an export),
/// which today's component keeps as a snapshot and no delta.
///
/// Today, every snapshot after a change also deletes the deltas made more than STEP_RETENTION_MS
/// before it (prosemirror.ts:242 deleteSteps). Rows are never deleted here, since they are the
/// content, so a row's steps count as deleted once the newest snapshot's row is that much newer
/// than it. `snapshot` is the newest snapshot's version: every change is snapshotted in its own
/// transaction, except typing, which is snapshotted once it settles (SETTLE_MS later), so the row
/// that reaches that version stands for the snapshot's time.
fn deltas(doc_id: &str, rows: &[Doc], snapshot: f64) -> AppResult<Vec<Delta>> {
    let created = |row: &Doc| row.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0);
    let mut end = 0i64;
    let mut ends = Vec::with_capacity(rows.len());
    for row in rows {
        end += steps_of(doc_id, row)?;
        ends.push(end);
    }
    let newest = rows.iter().zip(&ends).rfind(|(_, end)| **end as f64 <= snapshot).map(|(row, _)| created(row));
    let cutoff = newest.map_or(f64::NEG_INFINITY, |at| at - STEP_RETENTION_MS);
    let mut out = Vec::new();
    for (row, end) in rows.iter().zip(ends) {
        let Some(json) = row.get("stepJson") else { continue };
        let count = steps_of(doc_id, row)?;
        let steps = json
            .as_array()
            .and_then(|items| items.iter().map(|s| s.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>())
            .filter(|steps| steps.len() as i64 == count)
            .ok_or_else(|| broken(doc_id, "a row whose stepJson is not its steps"))?;
        let client_id = row
            .get("clientId")
            .filter(|c| c.is_string() || c.is_number())
            .cloned()
            .ok_or_else(|| broken(doc_id, "a row with steps but no clientId"))?;
        if created(row) < cutoff {
            continue;
        }
        out.push(Delta { end, steps, client_id });
    }
    Ok(out)
}

/// TS: the component's getSteps (lib.ts:219) and fetchSteps (lib.ts:155) with no target version:
/// the steps after `after`, each with the client id that sent it, from at most MAX_DELTA_FETCH
/// changes. Steps that are no longer kept are a plain error, "Missing steps", as today. `snapshot`
/// is the version of the page's newest snapshot (see `deltas`).
pub(crate) fn steps_after(r: &Read, doc_id: &str, after: f64, snapshot: f64) -> AppResult<(Vec<String>, Vec<Value>)> {
    let rows = rows(r, doc_id)?;
    let mut deltas: Vec<Delta> =
        deltas(doc_id, &rows, snapshot)?.into_iter().filter(|d| d.end as f64 > after).take(MAX_DELTA_FETCH).collect();
    if let Some(first) = deltas.first_mut() {
        let start = (first.end - first.steps.len() as i64) as f64;
        if start > after {
            return Err(AppError::Internal(anyhow::anyhow!(
                "Missing steps {}...{}",
                js_number_text(after + 1.0),
                js_number_text(start)
            )));
        } else if start < after {
            // JavaScript's slice truncates a fractional start.
            let skip = ((after - start) as usize).min(first.steps.len());
            first.steps.drain(..skip);
        }
    }
    if deltas.len() == MAX_DELTA_FETCH {
        let last = deltas.last().map_or(0, |d| d.end);
        tracing::warn!("Max delta fetch reached: {doc_id} {}...end stopped at {last}", js_number_text(after));
    }
    let (mut steps, mut client_ids) = (Vec::new(), Vec::new());
    for delta in deltas {
        client_ids.extend(std::iter::repeat_n(delta.client_id, delta.steps.len()));
        steps.extend(delta.steps);
    }
    Ok((steps, client_ids))
}

/// Stores `doc` as the page's content, counted as `steps` steps, and returns the page's new
/// version. `live` is the page as `live_content` read it in this transaction, or None for its first
/// content (today's first `submitSnapshot`, version 1, so `steps` is 1 then). The row holds only
/// what changed: the Yjs update that turns the stored state into `doc`. It is a snapshot, so it
/// holds no steps: `getSteps` cannot hand out steps from before it.
pub(crate) fn write_content(
    w: &Write,
    doc_id: &str,
    workspace_id: &str,
    live: Option<Live>,
    doc: &Node,
    steps: i64,
) -> AppResult<i64> {
    insert(w, doc_id, workspace_id, live, doc, steps, None)
}

/// Stores `doc`, which `steps` made from `live`, as an accepted change (today's component
/// submitSteps). The row also keeps the steps as sent and whose they were, for the editor's
/// `getSteps`.
pub(crate) fn write_steps(
    w: &Write,
    doc_id: &str,
    workspace_id: &str,
    live: Live,
    doc: &Node,
    steps: &[String],
    client_id: &Value,
) -> AppResult<i64> {
    insert(w, doc_id, workspace_id, Some(live), doc, steps.len() as i64, Some((steps, client_id)))
}

fn insert(
    w: &Write,
    doc_id: &str,
    workspace_id: &str,
    live: Option<Live>,
    doc: &Node,
    steps: i64,
    sent: Option<(&[String], &Value)>,
) -> AppResult<i64> {
    let (ydoc, mut mapping, version) = match live {
        Some(live) => (live.ydoc, live.mapping, live.version),
        None => (YDoc::new(client_id()), Mapping::default(), 0),
    };
    let update = ydoc.write(doc, &mut mapping);
    // For example, a mark on the document root passes check_document, but the root is a Yjs
    // fragment. Refuse a write if the stored page would differ from the accepted document.
    if !reads_back(&ydoc, doc) {
        krnl_core::unported!("storing document content that does not round-trip through Yjs");
    }
    let update = base64::engine::general_purpose::STANDARD.encode(update);
    let mut row = fields(json!({ "docId": doc_id, "workspaceId": workspace_id, "update": update, "steps": steps }));
    if let Some((sent, client_id)) = sent {
        row.insert("stepJson".into(), json!(sent));
        row.insert("clientId".into(), client_id.clone());
    }
    w.insert(Table::DocUpdates, row)?;
    Ok(version + steps)
}

/// Whether `doc` reads back unchanged once stored as Yjs data.
pub(crate) fn round_trips(doc: &Node) -> bool {
    let ydoc = YDoc::new(client_id());
    let mut mapping = Mapping::default();
    let _ = ydoc.write(doc, &mut mapping);
    reads_back(&ydoc, doc)
}

/// Whether `ydoc` reads as `doc`.
fn reads_back(ydoc: &YDoc, doc: &Node) -> bool {
    // TS: hub/convex/prosemirror.ts:82 liveDocument checks the final document.
    match check_document(ydoc.read().doc) {
        Ok(read) => read.to_json_string() == doc.to_json_string(),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use krnl_docs::document::parse_document;

    use super::*;
    use crate::functions::world::World;

    #[test]
    fn a_write_that_would_lose_a_root_mark_is_refused() {
        let w = World::new("doc-content-marked-root");
        let page = w.put(
            Table::Docs,
            json!({ "workspaceId": w.ws, "title": "Page", "markdown": "", "archived": false,
                    "createdBy": w.me, "updatedBy": w.me, "updatedAt": 0 }),
        );
        let doc = parse_document(
            &json!({ "type": "doc", "marks": [{ "type": "bold" }], "content": [{
                "type": "blockGroup", "content": [{ "type": "blockContainer", "attrs": { "id": "block" },
                    "content": [{ "type": "paragraph" }] }]
            }] })
            .to_string(),
        )
        .unwrap();
        assert!(!round_trips(&doc));
        let result = w.app.store.write(|t| Ok(write_content(t, &page, &w.ws, None, &doc, 1)?));
        assert!(matches!(result.unwrap_err().downcast_ref::<AppError>(), Some(AppError::Unported(_))));
        assert!(w.app.store.read(|r| Ok(live_content(r, &page)?.is_none())).unwrap());
    }
}
