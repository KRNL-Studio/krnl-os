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
//! - `submitSnapshot` for a page's first content: `write_content`. `submitSteps`: `write_group`.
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
use krnl_store::sync_seed::BaselineManifestV2;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::fields;
use super::js::js_number_text;
use super::str_of;

/// H2 can replace this baseline lookup with its signed workspace policy adapter.
pub(crate) fn shared_workspace(r: &Read, workspace: &str) -> AppResult<bool> {
    Ok(active_sync_manifest(r)?.is_some_and(|manifest| manifest.workspace.id() == workspace))
}

pub(crate) fn active_sync_manifest(r: &Read) -> AppResult<Option<BaselineManifestV2>> {
    if r.sync_capture_device_v2()?.is_none() {
        return Ok(None);
    }
    let manifest: String = r
        .conn()
        .prepare_cached("select manifest from sync_baseline_v2 where singleton = 1")
        .and_then(|mut query| query.query_row([], |row| row.get(0)))
        .map_err(anyhow::Error::from)?;
    let manifest: BaselineManifestV2 = serde_json::from_str(&manifest)?;
    if manifest.workspace.table() != Table::Workspaces {
        return Err(AppError::Internal(anyhow::anyhow!("Sync baseline does not name a workspace")));
    }
    Ok(Some(manifest))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepLink {
    format: u8,
    update_id: String,
    predecessor: String,
    result: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
}

impl StepLink {
    fn read(row: &Doc) -> Option<Self> {
        serde_json::from_value::<Self>(row.get("syncStep")?.clone()).ok().filter(|link| link.format == 1)
    }
}

type Fingerprint = [u8; 32];

fn fingerprint(row: &Doc) -> Fingerprint {
    let link = StepLink::read(row);
    let identity = match &link {
        Some(link) => (1, link.update_id.as_str(), link.request_id.as_deref(), Some(link.predecessor.as_str())),
        None => (0, str_of(row, "_id"), None, None),
    };
    let payload = (row.get("update"), row.get("steps"), row.get("stepJson"), row.get("clientId"));
    Sha256::digest(serde_json::to_vec(&(identity, payload)).expect("JSON values serialize")).into()
}

fn token(doc_id: &str, keys: &[Fingerprint]) -> String {
    let mut digest = Sha256::new();
    digest.update(b"krnl-doc-base-v1\0");
    digest.update((doc_id.len() as u64).to_be_bytes());
    digest.update(doc_id.as_bytes());
    for key in keys {
        digest.update(key);
    }
    format!("v1:{}", hex::encode(digest.finalize()))
}

pub(crate) struct NativeHistory<'a> {
    doc_id: &'a str,
    rows: Vec<Doc>,
    keys: Vec<Fingerprint>,
    pub token: String,
}

impl<'a> NativeHistory<'a> {
    pub fn read(r: &Read, doc_id: &'a str) -> AppResult<Self> {
        let rows = rows(r, doc_id)?;
        let mut keys: Vec<_> = rows.iter().map(fingerprint).collect();
        keys.sort_unstable();
        let token = token(doc_id, &keys);
        Ok(Self { doc_id, rows, keys, token })
    }

    /// A partial update set can exist before Yjs receives the missing dependencies.
    pub fn ready(&self) -> AppResult<Option<Live>> {
        if self.rows.is_empty() {
            Ok(None)
        } else {
            load_if_complete(self.doc_id, &self.rows, false)
        }
    }

    pub fn has_updates(&self) -> bool {
        !self.rows.is_empty()
    }

    fn add_link(&self, row: &mut Doc, request_id: Option<&str>) {
        let mut link = StepLink {
            format: 1,
            update_id: hex::encode(rand::random::<[u8; 16]>()),
            predecessor: self.token.clone(),
            result: String::new(),
            request_id: request_id.map(str::to_owned),
        };
        row.insert("syncStep".into(), json!(link));
        let mut keys = self.keys.clone();
        let key = fingerprint(row);
        keys.insert(keys.partition_point(|item| item < &key), key);
        link.result = token(self.doc_id, &keys);
        row.insert("syncStep".into(), json!(link));
    }

    pub fn receipt(&self, request: &str, base: &str, steps: &[String], client: &Value) -> AppResult<Option<String>> {
        let mut matching = self.rows.iter().filter_map(|row| {
            let link = StepLink::read(row)?;
            (link.request_id.as_deref() == Some(request)).then_some((row, link))
        });
        let Some((row, link)) = matching.next() else { return Ok(None) };
        if matching.next().is_some()
            || link.predecessor != base
            || row.get("clientId") != Some(client)
            || row.get("stepJson") != Some(&json!(steps))
        {
            return Err(AppError::app("conflict", "Document step request was already used"));
        }
        Ok(Some(link.result))
    }

    /// Walk backward from the exact current set. Deleting one group must reproduce its
    /// predecessor. No clock order, step count or unverified link can bridge a gap.
    pub fn continuation(&self, base: &str) -> Option<(Vec<String>, Vec<Value>)> {
        let mut current = self.token.clone();
        let mut keys = self.keys.clone();
        let mut groups = Vec::new();
        let mut links = std::collections::BTreeMap::<_, Vec<_>>::new();
        for row in &self.rows {
            if let Some(link) = StepLink::read(row) {
                links.entry(link.result.clone()).or_default().push((row, link));
            }
        }
        let newest = self.rows.last().and_then(|row| row["_creationTime"].as_f64()).unwrap_or(0.0);
        while current != base {
            if groups.len() == MAX_DELTA_FETCH {
                return None;
            }
            let [(row, link)] = links.get(&current)?.as_slice() else { return None };
            if row["_creationTime"].as_f64()? < newest - STEP_RETENTION_MS {
                return None;
            }
            keys.remove(keys.binary_search(&fingerprint(row)).ok()?);
            current = token(self.doc_id, &keys);
            if current != link.predecessor || keys.is_empty() {
                return None;
            }
            groups.push(delta_payload(self.doc_id, row).ok()?);
        }
        let (mut steps, mut clients) = (Vec::new(), Vec::new());
        for (group, client) in groups.into_iter().rev() {
            clients.extend(std::iter::repeat_n(client, group.len()));
            steps.extend(group);
        }
        Some((steps, clients))
    }
}

/// The live page: its document, its version, the ids of the rows it was read from, and their Yjs
/// state, which `update_to` changes.
pub(crate) struct Live {
    pub doc: Node,
    pub version: i64,
    pub rows: Vec<String>,
    ydoc: YDoc,
    mapping: Mapping,
}

/// A page's rows as one transaction read them, so the page can be worked out of them once that
/// transaction is over.
pub(crate) struct Stored {
    doc_id: String,
    rows: Vec<Doc>,
    serial: bool,
}

impl Stored {
    /// A page with no rows yet is being initialised.
    pub fn read(r: &Read, doc_id: &str) -> AppResult<Self> {
        let rows = rows(r, doc_id)?;
        if rows.is_empty() {
            return Err(initializing());
        }
        Ok(Self { doc_id: doc_id.to_owned(), serial: serial(r, &rows)?, rows })
    }

    pub fn live(&self) -> AppResult<Live> {
        load(&self.doc_id, &self.rows, self.serial)
    }
}

/// Whether the page still has exactly the rows it had when `rows` were read. A row never changes
/// once written, so the same ids are the same page.
pub(crate) fn unchanged(r: &Read, doc_id: &str, rows: &[String]) -> AppResult<bool> {
    let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", doc_id);
    let now = super::prosemirror::take_rows(r.walk_projected(&range, Order::Asc, &[])?, usize::MAX);
    Ok(now.iter().map(|row| str_of(row, "_id")).eq(rows.iter().map(String::as_str)))
}

pub(crate) fn initializing() -> AppError {
    AppError::app("conflict", "Document is being initialized; try again")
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
pub(crate) fn rows(r: &Read, doc_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", doc_id);
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let all = r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX);
    Ok(all.into_iter().map(Visible::into_inner).collect())
}

/// Whether one core wrote all these rows, one after another. Each write reads every row of its page in its own
/// transaction, so in a workspace that no other device writes to, each was made on all those before it.
fn serial(r: &Read, rows: &[Doc]) -> AppResult<bool> {
    let Some(row) = rows.first() else { return Ok(true) };
    Ok(rows.iter().all(|row| !row.contains_key("syncStep")) && !shared_workspace(r, str_of(row, "workspaceId"))?)
}

fn steps_of(doc_id: &str, row: &Doc) -> AppResult<i64> {
    row.get("steps").and_then(Value::as_i64).filter(|n| *n >= 0).ok_or_else(|| broken(doc_id, "a row without steps"))
}

/// TS: the component's `latestVersion`: the page's version, or None when it has no content yet.
pub(crate) fn latest_version(r: &Read, doc_id: &str) -> AppResult<Option<i64>> {
    version_of(doc_id, &rows(r, doc_id)?)
}

/// The version that `rows`, all the page's rows, bring it to.
pub(crate) fn version_of(doc_id: &str, rows: &[Doc]) -> AppResult<Option<i64>> {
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
    load(doc_id, &rows, serial(r, &rows)?).map(Some)
}

/// The original snapshot by itself, for verifying a standalone import in a signed baseline.
pub(crate) fn initial_content(r: &Read, doc_id: &str) -> AppResult<Option<(Doc, Live)>> {
    let range = Index::get(Table::DocUpdates, "by_docId")?.eq("docId", doc_id);
    let rows = super::prosemirror::take_rows(r.walk(&range, Order::Asc, None)?, 1);
    let live = rows.first().map(|_| load(doc_id, &rows, true)).transpose()?;
    Ok(rows.into_iter().next().zip(live))
}

/// The page as the rows up to and including the last one whose version is at most `version` made
/// it: what a snapshot taken at that version holds. None when even the first row ends past it.
/// `rows` are all the page's rows.
pub(crate) fn content_through(r: &Read, doc_id: &str, rows: &[Doc], version: f64) -> AppResult<Option<Live>> {
    let mut end = 0i64;
    let mut kept = 0;
    for row in rows {
        end += steps_of(doc_id, row)?;
        if end as f64 > version {
            break;
        }
        kept += 1;
    }
    if kept == 0 {
        return Ok(None);
    }
    load(doc_id, &rows[..kept], serial(r, rows)?).map(Some)
}

/// The version the page's first row brought it to: today's original snapshot, which pruning keeps
/// (the component's submitSnapshot deletes older snapshots "except the original one").
pub(crate) fn first_version(doc_id: &str, rows: &[Doc]) -> AppResult<Option<i64>> {
    rows.first().map(|row| steps_of(doc_id, row)).transpose()
}

fn load(doc_id: &str, rows: &[Doc], serial: bool) -> AppResult<Live> {
    load_if_complete(doc_id, rows, serial)?.ok_or_else(initializing)
}

fn load_if_complete(doc_id: &str, rows: &[Doc], serial: bool) -> AppResult<Option<Live>> {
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
    let load = if serial { YDoc::load_serial } else { YDoc::load };
    let ydoc = load(client_id(), &refs).map_err(|e| broken(doc_id, e))?;
    // review-310 finding 2: a row that builds on one this device lacks (once rows sync) is not in
    // the document yet, but its steps are counted. Reading it would hand out a version the content
    // does not have, and a write on it would drop that row's change. Until the missing row comes,
    // the page is not ready, as today's is before its first snapshot.
    if !ydoc.complete() {
        return Ok(None);
    }
    let read = ydoc.read();
    // TS: prosemirror.ts:79 checkDocument(transform.doc). A RangeError there is a server error.
    let doc = match check_document(read.doc) {
        Ok(doc) => doc,
        Err(CheckError::App(e)) => return Err(e),
        Err(CheckError::Pm(e)) => return Err(AppError::Internal(anyhow::Error::new(e))),
    };
    let rows = rows.iter().map(|row| str_of(row, "_id").to_owned()).collect();
    Ok(Some(Live { doc, version, rows, ydoc, mapping: read.mapping }))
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

fn delta_payload(doc_id: &str, row: &Doc) -> AppResult<(Vec<String>, Value)> {
    let count = steps_of(doc_id, row)?;
    let steps = row
        .get("stepJson")
        .and_then(Value::as_array)
        .and_then(|items| items.iter().map(|s| s.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>())
        .filter(|steps| steps.len() as i64 == count)
        .ok_or_else(|| broken(doc_id, "a row whose stepJson is not its steps"))?;
    let client_id = row
        .get("clientId")
        .filter(|c| c.is_string() || c.is_number())
        .cloned()
        .ok_or_else(|| broken(doc_id, "a row with steps but no clientId"))?;
    Ok((steps, client_id))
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
        if !row.contains_key("stepJson") {
            continue;
        }
        let (steps, client_id) = delta_payload(doc_id, row)?;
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
/// is the version of the page's newest snapshot (see `deltas`), and `rows` are all the page's rows.
pub(crate) fn steps_after(
    doc_id: &str,
    rows: &[Doc],
    after: f64,
    snapshot: f64,
) -> AppResult<(Vec<String>, Vec<Value>)> {
    let mut deltas: Vec<Delta> =
        deltas(doc_id, rows, snapshot)?.into_iter().filter(|d| d.end as f64 > after).take(MAX_DELTA_FETCH).collect();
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
    let version = live.as_ref().map_or(0, |live| live.version);
    insert(w, doc_id, workspace_id, update_to(live, doc).ok_or_else(not_storable)?, steps, None)?;
    Ok(version + steps)
}

/// The steps of an accepted change (today's component submitSteps) and whose they were, which its
/// row keeps for the editor's `getSteps`.
pub(crate) struct StepGroup<'a> {
    pub steps: &'a [String],
    pub client_id: &'a Value,
    pub request_id: Option<&'a str>,
}

/// Stores `update`, which `update_to` made from the page as it is now, as the accepted change
/// `group`.
pub(crate) fn write_group(
    w: &Write,
    doc_id: &str,
    workspace_id: &str,
    update: String,
    group: StepGroup<'_>,
) -> AppResult<()> {
    insert(w, doc_id, workspace_id, update, group.steps.len() as i64, Some(group))
}

/// The Yjs update, as a row holds it, that turns the page into `doc`. None when `doc` would not
/// read back as it is: for example, a mark on the document root passes check_document, but the root
/// is a Yjs fragment. Today's backend stores ProseMirror JSON and keeps such a mark; the core
/// cannot, so it refuses the page before anything is written (DECISIONS.md, 16 Dec 2026).
pub(crate) fn update_to(live: Option<Live>, doc: &Node) -> Option<String> {
    let (ydoc, mut mapping) = match live {
        Some(live) => (live.ydoc, live.mapping),
        None => (YDoc::new(client_id()), Mapping::default()),
    };
    let update = ydoc.write(doc, &mut mapping);
    reads_back(&ydoc, doc).then(|| base64::engine::general_purpose::STANDARD.encode(update))
}

fn insert(
    w: &Write,
    doc_id: &str,
    workspace_id: &str,
    update: String,
    steps: i64,
    sent: Option<StepGroup<'_>>,
) -> AppResult<()> {
    let mut row = fields(json!({ "docId": doc_id, "workspaceId": workspace_id, "steps": steps }));
    row.insert("update".into(), Value::String(update));
    if let Some(group) = sent {
        row.insert("stepJson".into(), group.steps.iter().cloned().map(Value::String).collect());
        row.insert("clientId".into(), group.client_id.clone());
        if shared_workspace(w, workspace_id)? {
            NativeHistory::read(w, doc_id)?.add_link(&mut row, group.request_id);
        }
    }
    w.insert(Table::DocUpdates, row)?;
    Ok(())
}

/// The refusal for a page that would not read back as it was sent.
pub(crate) fn not_storable() -> AppError {
    AppError::app("bad_request", "This page has content that cannot be saved as written")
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
        Ok(read) => read == *doc || read.to_json_string() == doc.to_json_string(),
        Err(_) => false,
    }
}

#[cfg(test)]
pub(super) mod tests {
    use krnl_core::sync_types::{ImportOrigin, TypedRowId};
    use krnl_docs::document::parse_document;
    use krnl_store::sync_seed::{BaselineOriginV2, BaselinePageV2, BaselineTargetV2};

    use super::*;
    use crate::functions::world::World;

    pub(crate) fn activate_shared_baseline(
        w: &Write,
        workspace: &str,
        import: Option<ImportOrigin>,
        rows: impl IntoIterator<Item = TypedRowId>,
        device: [u8; 32],
    ) -> anyhow::Result<()> {
        let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
        let explicit: std::collections::BTreeSet<_> = rows.into_iter().chain([workspace.clone()]).collect();
        let baseline = w
            .baseline_workspace_rows_v2(&workspace)?
            .union(&explicit)
            .map(|row| {
                let origin = if import.is_some() && explicit.contains(row) {
                    BaselineOriginV2::Imported
                } else {
                    BaselineOriginV2::Legacy
                };
                Ok(w.baseline_row_v2(row.clone(), origin, |_| true)?.expect("baseline fixture row"))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        let hash = |bytes: &[u8]| Sha256::digest(bytes).into();
        let page = BaselinePageV2::new(0, baseline);
        let manifest = BaselineManifestV2::new(workspace, import, vec![page.digest(hash)?]);
        let pin = manifest.digest(hash)?;
        let legacy_head = w.baseline_legacy_head_v2()?;
        w.begin_baseline_v2(pin, &manifest, BaselineTargetV2::Source { legacy_head }, hash)?;
        w.install_baseline_page_v2(pin, &page, hash)?;
        w.activate_baseline_v2(pin, device)
    }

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
        let error = result.unwrap_err();
        let Some(AppError::App { code, message }) = error.downcast_ref::<AppError>() else { panic!("{error}") };
        assert_eq!((*code, message.as_str()), ("bad_request", "This page has content that cannot be saved as written"));
        assert!(w.app.store.read(|r| Ok(live_content(r, &page)?.is_none())).unwrap());
    }
    /// A page with only its first content, one typed character after it, and whether its rows are serial.
    fn typed_page(w: &World) -> (String, bool) {
        let page = w.put(
            Table::Docs,
            json!({ "workspaceId": w.ws, "title": "Page", "markdown": "", "archived": false,
                    "createdBy": w.me, "updatedBy": w.me, "updatedAt": 0 }),
        );
        let doc = |text: &str| {
            let blocks = json!([{ "id": "block", "type": "paragraph", "content": text }]);
            krnl_docs::document::blocks_node(&blocks).unwrap()
        };
        let serial = w.app.store.write(|t| {
            write_content(t, &page, &w.ws, None, &doc("Order lantern"), 1)?;
            let live = live_content(t, &page)?.expect("the page has content");
            let update = update_to(Some(live), &doc("Order lanterns")).expect("a page that can be stored");
            let group = StepGroup { steps: &["{}".into()], client_id: &json!("tab"), request_id: None };
            write_group(t, &page, &w.ws, update, group)?;
            assert_eq!(live_content(t, &page)?.expect("the page has content").version, 2);
            Ok(serial(t, &rows(t, &page)?)?)
        });
        (page, serial.unwrap())
    }

    #[test]
    fn rows_are_loaded_together_only_where_no_other_device_writes() {
        let w = World::new("doc-content-serial");
        let (page, serial_alone) = typed_page(&w);
        assert!(serial_alone);
        w.app.store.write(|t| activate_shared_baseline(t, &w.ws, None, [], [1; 32])).unwrap();
        assert!(!w.app.store.read(|r| Ok(serial(r, &rows(r, &page)?)?)).unwrap(), "typed before it was shared");
        assert!(!typed_page(&w).1, "typed since");
        // The rows say so too, wherever they are read.
        let mut row = json!({ "workspaceId": "another", "syncStep": {} }).as_object().unwrap().clone();
        assert!(!w.app.store.read(|r| Ok(serial(r, &[row.clone()])?)).unwrap());
        row.remove("syncStep");
        assert!(w.app.store.read(|r| Ok(serial(r, &[row.clone()])?)).unwrap());
    }
}
