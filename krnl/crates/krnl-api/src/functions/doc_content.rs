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
//! - `getSnapshot` and `getSteps` (to rebuild the live page): `live_content`.
//! - `latestVersion`: `latest_version`.
//! - `submitSnapshot` for a page's first content, and `submitSteps` after that: `write_content`.
//! - `submitSnapshot` and `deleteSteps` after a change (prosemirror.ts `snapshot`): nothing. They
//!   only bound how many steps a load replays; here every load reads every row. Merging old rows
//!   into one is a follow-up, and needs care once rows sync between devices.

use base64::Engine;
use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{check_document, CheckError};
use krnl_docs::pm::model::Node;
use krnl_docs::yjs::{Mapping, YDoc};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::fields;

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
    let engine = base64::engine::general_purpose::STANDARD;
    let mut updates = Vec::with_capacity(rows.len());
    let mut version = 0i64;
    for row in &rows {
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
    Ok(Some(Live { doc, version, ydoc, mapping: read.mapping }))
}

/// Stores `doc` as the page's content, counted as `steps` steps, and returns the page's new
/// version. `live` is the page as `live_content` read it in this transaction, or None for its first
/// content (today's first `submitSnapshot`, version 1, so `steps` is 1 then). The row holds only
/// what changed: the Yjs update that turns the stored state into `doc`.
pub(crate) fn write_content(
    w: &Write,
    doc_id: &str,
    workspace_id: &str,
    live: Option<Live>,
    doc: &Node,
    steps: i64,
) -> AppResult<i64> {
    let (ydoc, mut mapping, version) = match live {
        Some(live) => (live.ydoc, live.mapping, live.version),
        None => (YDoc::new(client_id()), Mapping::default(), 0),
    };
    let update = ydoc.write(doc, &mut mapping);
    let update = base64::engine::general_purpose::STANDARD.encode(update);
    w.insert(
        Table::DocUpdates,
        fields(json!({ "docId": doc_id, "workspaceId": workspace_id, "update": update, "steps": steps })),
    )?;
    Ok(version + steps)
}

/// Whether `doc` reads back unchanged once stored as Yjs data (y-prosemirror's encoding keeps no
/// marks on nodes other than text, and leaves out attributes set to null).
pub(crate) fn round_trips(doc: &Node) -> bool {
    let ydoc = YDoc::new(client_id());
    let mut mapping = Mapping::default();
    let _ = ydoc.write(doc, &mut mapping);
    // TS: hub/convex/prosemirror.ts:82 liveDocument checks the final document.
    match check_document(ydoc.read().doc) {
        Ok(read) => read.to_json_string() == doc.to_json_string(),
        Err(_) => false,
    }
}
