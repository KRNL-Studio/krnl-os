//! hub/convex/prosemirror.ts: document access, content transactions, recorded revisions, and the
//! editor's sync API (getSnapshot, latestVersion, getSteps, submitSnapshot, submitSteps) with its
//! typing batches. doc_content.rs says how the component's snapshots and steps are kept here.

use krnl_core::access::{check, Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::blocknote::blocks_to_markdown;
use krnl_docs::document::{document_blocks, parse_document};
use krnl_docs::guards::{
    check_made, check_steps, expect_current, joins_session, transform_steps, valid_version, CHANGED,
};
use krnl_docs::pm::model::Node;
use krnl_docs::pm::step::Step;
use krnl_docs::pm::transform::Transform;
use krnl_docs::revisions::{RevisionKind, RevisionMetadata, RECENT_HISTORY_MS};
use krnl_docs::smallest::smallest_edit;
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

use super::agent_api::{agent_for, read_agent_member};
use super::args::{args, id_arg, optional};
use super::database_computed::prepare_local_computed;
use super::database_shared::js_string;
use super::database_values::validate_config;
use super::databases::visible_view;
use super::doc_content::{self, Live, NativeHistory, StepGroup, Stored};
use super::files_access;
use super::js::{js_number, js_slice, truthy};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{access, in_workspace, member_of, viewer_for, Feature, Level, Place, REVOKED_CONNECTION};
use crate::rpc::{Ctx, Identity, Reply};
use crate::App;

pub const FUNCTIONS: Functions = &[
    ("prosemirror:getSnapshot", Run::Query(get_snapshot)),
    ("prosemirror:latestVersion", Run::Query(latest_version)),
    ("prosemirror:getSteps", Run::Query(get_steps)),
    ("prosemirror:submitSnapshot", Run::Mutation(submit_snapshot)),
    ("prosemirror:submitSteps", Run::Mutation(submit_steps)),
    ("prosemirror:nativeRead", Run::Query(native_read)),
    ("prosemirror:nativeSubmit", Run::Mutation(native_submit)),
    ("prosemirror:nativeDrafts", Run::Query(native_drafts)),
    ("prosemirror:nativeSaveDraft", Run::Mutation(native_save_draft)),
];
pub const JOBS: Jobs = &[("prosemirror:settle", Job::Mutation(settle))];

// TS: hub/convex/prosemirror.ts:22 documentCaller
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DocumentCaller {
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    pub token_hash: Option<String>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    pub mcp_token_hash: Option<String>,
    #[serde(default, deserialize_with = "optional", skip_serializing_if = "Option::is_none")]
    pub grant_token_hash: Option<String>,
}

impl DocumentCaller {
    /// The caller fields that are defined, with the document id for an internal call.
    pub(crate) fn arguments(&self, doc_id: &str) -> Value {
        let mut out = json!({ "docId": doc_id });
        for (name, value) in [
            ("tokenHash", &self.token_hash),
            ("agent", &self.agent),
            ("mcpTokenHash", &self.mcp_token_hash),
            ("grantTokenHash", &self.grant_token_hash),
        ] {
            if let Some(value) = value {
                out[name] = json!(value);
            }
        }
        out
    }
}

pub(crate) struct DocumentAccess {
    /// The page's row without its words (`page_head`).
    pub doc: Doc,
    pub me: Doc,
    /// The app a person's connection belongs to, such as Claude, when the call came through one.
    pub app: Option<String>,
}

/// A page's row without its words, which would cost as much to read as the page is long.
fn page_row(r: &Read, id: &str) -> AppResult<Option<Doc>> {
    Ok(r.page_head(id)?.map(|(row, _)| row))
}

// TS: hub/convex/prosemirror.ts:30 documentAccess
pub(crate) fn document_access(
    ctx: &Ctx,
    r: &Read,
    id: &str,
    edit: bool,
    caller: &DocumentCaller,
    record: Option<&Write>,
) -> AppResult<DocumentAccess> {
    let token = caller.token_hash.as_deref().filter(|s| !s.is_empty());
    let agent = caller.agent.as_deref().filter(|s| !s.is_empty());
    if (caller.token_hash.is_some() || caller.agent.is_some())
        && (token.is_none() || agent.is_none() || caller.mcp_token_hash.is_some())
    {
        return Err(AppError::app("bad_request", "Use exactly one complete document caller"));
    }
    if caller.mcp_token_hash.as_deref() == Some("") {
        return Err(AppError::app("unauthenticated", "Invalid OAuth token"));
    }
    if let Some(grant) = &caller.grant_token_hash {
        let live = match token {
            Some(token) => super::mcp_oauth::agent_grant_live(ctx.app, r, grant, token)?,
            None => false,
        };
        if !live {
            return Err(AppError::app("forbidden", REVOKED_CONNECTION));
        }
    }
    let doc = if krnl_core::id::is_id_of(id, Table::Docs) { page_row(r, id)? } else { None };
    let doc =
        doc.filter(|d| !edit || !truthy(d.get("archived"))).ok_or_else(|| AppError::app("not_found", "No such doc"))?;
    // TS: prosemirror.ts:47-52. principalFor precedes the agent/member lookup, after the document lookup.
    let principal = match caller.mcp_token_hash.as_deref() {
        Some(hash) if !hash.is_empty() => {
            let principal = super::mcp_oauth::principal_for(ctx.app, r, hash)?;
            let allowed =
                principal.filter(|p| p.workspace_id == str_of(&doc, "workspaceId") && !(edit && p.scope != "write"));
            if allowed.is_none() {
                return Err(AppError::app("forbidden", "OAuth grant does not allow this document operation"));
            }
            allowed
        }
        _ => None,
    };
    let app = match &principal {
        Some(p) => super::mcp_oauth::app_name(r, &p.grant_id)?,
        None => None,
    };
    let me = match principal {
        Some(p) => Some(p.member),
        None => match (token, agent) {
            (Some(token), Some(agent)) => Some(match record {
                Some(w) => agent_for(ctx, w, token, agent, false)?.1,
                None => read_agent_member(ctx, r, token, agent)?,
            }),
            _ => member_of(ctx, r, str_of(&doc, "workspaceId"))?,
        },
    };
    let me = me
        .filter(|m| !truthy(m.get("removed")) && m.get("workspaceId") == doc.get("workspaceId"))
        .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?;
    let ac = access(ctx, r, &me);
    if ac.at(&ac.doc_place(&doc, None)?)?.docs < if edit { Level::Edit } else { Level::View } {
        return Err(AppError::app("forbidden", format!("You cannot {} this doc", if edit { "edit" } else { "read" })));
    }
    Ok(DocumentAccess { doc, me, app })
}

// TS: hub/convex/prosemirror.ts:68 liveDocument
pub(crate) fn live_document(r: &Read, doc_id: &str) -> AppResult<Live> {
    doc_content::live_content(r, doc_id)?.ok_or_else(doc_content::initializing)
}

/// What a page shows, worked out once for everything that needs it.
pub(crate) struct Shown {
    pub markdown: String,
    pub blocks: Vec<Value>,
}

impl Shown {
    pub(crate) fn of(doc: &Node) -> AppResult<Self> {
        #[cfg(test)]
        tests::SHOWN.with(|n| n.set(n.get() + 1));
        let blocks = document_blocks(doc)?;
        Ok(Self { markdown: blocks_to_markdown(&blocks), blocks })
    }
}

// TS: hub/convex/prosemirror.ts:85 DocumentResult
pub(crate) struct DocumentResult {
    pub revision: i64,
    pub base_version: i64,
    base_token: Option<String>,
    pub markdown: String,
    pub blocks: Vec<Value>,
}

impl DocumentResult {
    /// As the caller gets it. The blocks move into it, since they can be a whole page.
    pub(crate) fn into_json(self) -> Value {
        let mut out = json!({ "revision": self.revision, "baseVersion": self.base_version });
        if let Some(token) = self.base_token {
            out["baseToken"] = Value::String(token);
        }
        out["markdown"] = Value::String(self.markdown);
        out["blocks"] = Value::Array(self.blocks);
        out
    }
}

// TS: hub/convex/prosemirror.ts:92 resultFor
fn result_for(page: Shown, revision: i64, base_version: i64) -> DocumentResult {
    DocumentResult { revision, base_version, base_token: None, markdown: page.markdown, blocks: page.blocks }
}

/// The older action argument only carries a number. A shared read issues a profile-local
/// handle for the exact digest so the same read/write/restore path can carry it through.
fn shared_write_base(w: &Write, doc: &Doc) -> AppResult<Option<(String, i64)>> {
    use krnl_store::rusqlite::OptionalExtension;

    if !doc_content::shared_workspace(w, str_of(doc, "workspaceId"))? {
        return Ok(None);
    }
    let token = NativeHistory::read(w, str_of(doc, "_id"))?.token;
    let key = format!("native_doc_write_base_v1:{token}");
    let handle = (|| -> anyhow::Result<i64> {
        let existing = w
            .conn()
            .query_row("select cast(value as integer) from meta where key = ?1", [&key], |r| r.get(0))
            .optional()?;
        if let Some(handle) = existing {
            return Ok(handle);
        }
        const COUNTER: &str = "native_doc_write_base_v1_next";
        const MAX_SAFE: i64 = (1 << 53) - 1;
        // Begin beyond any practical step count. Different profiles allocate independently.
        let first = (1i64 << 51) + (rand::random::<i64>() & ((1i64 << 50) - 1));
        let next: i64 = w.conn().query_row(
            "insert into meta (key, value) values (?1, ?2)
             on conflict (key) do update set value = cast(meta.value as integer) + 1
             returning cast(value as integer)",
            (COUNTER, first),
            |r| r.get(0),
        )?;
        anyhow::ensure!(next <= MAX_SAFE, "native document base handles exhausted");
        w.conn().execute("insert into meta (key, value) values (?1, ?2)", (&key, next))?;
        Ok(next)
    })()?;
    Ok(Some((token, handle)))
}

#[derive(Default)]
pub(crate) struct RecordOptions {
    pub kind: Option<RevisionKind>,
    pub restored_from: Option<f64>,
}

/// An index's internal `.take(n)`, after the caller has checked document access.
pub(crate) fn take_rows(walk: Walk<impl Iterator<Item = Doc>>, n: usize) -> Vec<Doc> {
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    walk.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, n).into_iter().map(Visible::into_inner).collect()
}

/// Convex's `.unique()` on an index refuses a second row.
pub(crate) fn unique_row(r: &Read, range: &IndexRange) -> AppResult<Option<Doc>> {
    let mut rows = take_rows(r.walk(range, Order::Asc, None)?, 2);
    if rows.len() > 1 {
        return Err(AppError::Internal(anyhow::anyhow!(
            "unique() query returned more than one result from table {}: [{}, ...]",
            range.index().table().name(),
            rows.iter().map(|d| str_of(d, "_id")).collect::<Vec<_>>().join(", ")
        )));
    }
    Ok(rows.pop())
}

/// The first revision in `range`, without the page it holds. A plain walk reads its rows by the
/// batch, and a batch of revisions is that many copies of the page.
fn first_without_words(r: &Read, range: &IndexRange, order: Order) -> AppResult<Option<Doc>> {
    const FIELDS: &[&str] =
        &["revision", "createdBy", "createdAt", "updatedAt", "kind", "reason", "restoredFrom", "protected"];
    Ok(take_rows(r.walk_projected_batch(range, order, FIELDS, None, 1)?, 1).pop())
}

/// Stored JavaScript numbers can have either JSON number representation, including `1.0`.
fn revision_of(row: &Doc) -> Option<i64> {
    row.get("revision").and_then(Value::as_f64).map(|n| n as i64)
}

// TS: hub/convex/prosemirror.ts:96 recordDocument
#[allow(clippy::too_many_arguments, reason = "Keeps recordDocument's arguments in their TypeScript order")]
pub(crate) fn record_document(
    ctx: &Ctx,
    w: &Write,
    doc_id: &str,
    created_by: &str,
    reason: Option<&str>,
    page: Option<&Shown>,
    options: RecordOptions,
) -> AppResult<i64> {
    let row = w.get(Table::Docs, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?;
    let live;
    let Shown { markdown, blocks } = match page {
        Some(page) => page,
        None => {
            live = Shown::of(&live_document(w, doc_id)?.doc)?;
            &live
        }
    };
    if options.kind != Some(RevisionKind::Restore) {
        super::doc_mentions::notify_mentions(ctx, w, &row, row.get("blocks"), blocks, created_by)?;
    }
    let previous = revision_of(&row);
    let revision = previous.unwrap_or(0) + 1;
    let now = now_ms();
    let kind = options.kind.unwrap_or(RevisionKind::Created);
    if let Some(restored_from) = options.restored_from {
        let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?
            .eq("docId", doc_id)
            .eq("revision", js_number(restored_from));
        let source = unique_row(w, &range)?.ok_or_else(|| AppError::app("not_found", "No such revision"))?;
        w.patch(Table::DocRevisions, str_of(&source, "_id"), fields(json!({ "protected": true })))?;
    }
    let status = row.get("status").and_then(Value::as_str);
    let latest = if kind == RevisionKind::Edit && status.unwrap_or("draft") == "draft" {
        let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", doc_id);
        first_without_words(w, &range, Order::Desc)?
    } else {
        None
    };
    let metadata = latest.as_ref().map(|d| RevisionMetadata {
        revision: revision_of(d).unwrap_or(0),
        created_by: str_of(d, "createdBy").to_owned(),
        created_at: d.get("createdAt").and_then(Value::as_f64).unwrap_or(0.0),
        updated_at: d.get("updatedAt").and_then(Value::as_f64),
        kind: d.get("kind").and_then(Value::as_str).and_then(RevisionKind::parse),
        reason: d.get("reason").and_then(Value::as_str).map(str::to_owned),
        restored_from: d.get("restoredFrom").and_then(Value::as_f64),
        protected: d.get("protected").and_then(Value::as_bool),
    });
    let mut maintained = false;
    if joins_session(metadata.as_ref(), previous, created_by, kind, status, now) {
        let latest = latest.as_ref().expect("a joined session has a latest revision");
        let mut patch = fields(json!({
            "revision": revision, "markdown": null,
            "updatedAt": js_number(now), "reason": reason.map(|s| js_slice(s, 500)),
        }));
        patch.insert("blocks".into(), Value::Array(blocks.clone()));
        w.patch(Table::DocRevisions, str_of(latest, "_id"), patch)?;
    } else {
        let mut saved = fields(json!({
            "docId": doc_id, "workspaceId": row["workspaceId"], "revision": revision,
            "kind": kind.as_str(), "createdBy": created_by, "createdAt": js_number(now),
        }));
        saved.insert("blocks".into(), Value::Array(blocks.clone()));
        // TS: undefined insert fields are absent; null in a patch removes the field.
        if let Some(source) = options.restored_from {
            saved.insert("restoredFrom".into(), js_number(source));
        }
        if let Some(reason) = reason {
            saved.insert("reason".into(), json!(js_slice(reason, 500)));
        }
        w.insert(Table::DocRevisions, saved)?;
        if kind == RevisionKind::Edit
            && now - row.get("revisionMaintenanceAt").and_then(Value::as_f64).unwrap_or(0.0) >= 3_600_000.0
        {
            maintained = true;
            let cutoff = now - RECENT_HISTORY_MS;
            let range = Index::get(Table::DocRevisions, "by_docId_and_createdAt")?
                .eq("docId", doc_id)
                .lt("createdAt", js_number(cutoff));
            if first_without_words(w, &range, Order::Asc)?.is_some() {
                crate::scheduler::run_after(
                    w,
                    0.0,
                    "revisionMaintenance:compact",
                    json!({ "docId": doc_id, "cutoff": js_number(cutoff) }),
                )?;
            }
        }
    }
    let mut patch = fields(json!({
        "revision": revision, "markdown": markdown, "searchTail": krnl_docs::knowledge::search_tail(markdown),
        "updatedAt": js_number(now), "updatedBy": created_by,
    }));
    patch.insert("blocks".into(), Value::Array(blocks.clone()));
    if maintained {
        patch.insert("revisionMaintenanceAt".into(), js_number(now));
    }
    if kind != RevisionKind::Status {
        patch.extend(fields(json!({ "status": "draft", "reviewedAt": null, "reviewedBy": null })));
        // The first snapshot records a baseline and keeps a successor that was already saved.
        if kind != RevisionKind::Created {
            patch.insert("supersededBy".into(), Value::Null);
        }
    }
    w.patch(Table::Docs, doc_id, patch)?;
    if kind != RevisionKind::Status {
        if doc_content::shared_workspace(w, str_of(&row, "workspaceId"))? {
            w.project_locally(|w| Ok(super::knowledge::refresh_links_for(w, doc_id, markdown, Some(blocks))?))?;
        } else {
            super::knowledge::refresh_links_for(w, doc_id, markdown, Some(blocks))?;
        }
    }
    Ok(revision)
}

// TS: hub/convex/prosemirror.ts:195 validVersion and :199 expectCurrent use krnl_docs::guards.
// TS: hub/convex/prosemirror.ts:208 transformSteps uses krnl_docs::guards::transform_steps.

// TS: hub/convex/prosemirror.ts:233 snapshot
fn snapshot(_w: &Write, _doc_id: &str, _doc: &Node, _version: i64) {
    // Nothing to prune in Yjs. See doc_content.rs's header for the snapshot and step mapping.
}

pub(crate) struct Settled {
    pub before: i64,
    /// Who typed what was recorded. None when several people did.
    pub by: Option<String>,
}

/// The typing that waits to be recorded, oldest first. Each row is one person's run of typing: it
/// starts at the row's `fromVersion` and ends where the next one starts.
fn waiting_typing(r: &Read, doc_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DocEdits, "by_docId")?.eq("docId", doc_id);
    let mut runs = take_rows(r.walk(&range, Order::Asc, None)?, usize::MAX);
    runs.sort_by(|a, b| typed_from(a).total_cmp(&typed_from(b)));
    Ok(runs)
}

fn typed_from(run: &Doc) -> f64 {
    run.get("fromVersion").and_then(Value::as_f64).unwrap_or(0.0)
}

// TS: hub/convex/prosemirror.ts:254 settleEdits. Each author gets one entry, with the page as they
// last left it, in the order they stopped. The last one holds the live page.
pub(crate) fn settle_edits(ctx: &Ctx, w: &Write, doc_id: &str) -> AppResult<Option<Settled>> {
    let runs = waiting_typing(w, doc_id)?;
    let Some(first) = runs.first() else { return Ok(None) };
    for run in &runs {
        w.delete(Table::DocEdits, str_of(run, "_id"))?;
    }
    let Some(row) = w.get(Table::Docs, doc_id)? else { return Ok(None) };
    let rows = doc_content::rows(w, doc_id)?;
    let page_at =
        |version| doc_content::content_through(w, doc_id, &rows, version)?.ok_or_else(doc_content::initializing);
    let live = page_at(f64::INFINITY)?;
    if live.version as f64 <= typed_from(first) {
        return Ok(None);
    }
    snapshot(w, doc_id, &live.doc, live.version);
    let before = revision_of(&row).unwrap_or(0);
    let mut authors = 0;
    for (i, run) in runs.iter().enumerate() {
        let by = str_of(run, "memberId");
        let later = &runs[i + 1..];
        if later.iter().any(|run| str_of(run, "memberId") == by) {
            continue;
        }
        let left = match later.first() {
            Some(next) => Shown::of(&page_at(typed_from(next))?.doc)?,
            None => Shown::of(&live.doc)?,
        };
        let options = RecordOptions { kind: Some(RevisionKind::Edit), ..Default::default() };
        record_document(ctx, w, doc_id, by, Some("human edit"), Some(&left), options)?;
        authors += 1;
    }
    Ok(Some(Settled { before, by: (authors == 1).then(|| str_of(first, "memberId").to_owned()) }))
}

/// Internal jobs have no authenticated user. The context supplies only their access memo.
pub(crate) fn nobody() -> Identity {
    Identity { token_identifier: String::new(), name: String::new(), email: String::new() }
}

// TS: hub/convex/prosemirror.ts:272 settle
fn settle(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Args {
        doc_id: String,
        edit_id: String,
    }
    let a: Args = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    id_arg(&a.edit_id, Table::DocEdits, "editId")?;
    if w.get(Table::DocEdits, &a.edit_id)?.is_none() {
        return Ok(Value::Null);
    }
    settle_edits(&Ctx::new(app, &nobody()), w, &a.doc_id)?;
    Ok(Value::Null)
}

// TS: hub/convex/databaseLinked.ts:78 checkLinkedBlocks
pub(crate) fn check_linked_blocks(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    blocks: &[Value],
    previous: &[Value],
) -> AppResult<()> {
    // TS: hub/convex/databaseLinked.ts:84 refs
    fn refs<'a>(items: &'a [Value], out: &mut Vec<&'a Value>) {
        for block in items {
            if block.get("type").and_then(Value::as_str) == Some("databaseView") {
                out.push(block);
            }
            if let Some(children) = block.get("children").and_then(Value::as_array) {
                refs(children, out);
            }
        }
    }
    let (mut old, mut current) = (Vec::new(), Vec::new());
    refs(previous, &mut old);
    refs(blocks, &mut current);
    // `===`: missing differs from null, and objects compare by identity, not their contents.
    let same = |a: Option<&Value>, b: Option<&Value>| match (a, b) {
        (Some(a @ (Value::Array(_) | Value::Object(_))), Some(b)) => std::ptr::eq(a, b),
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64().is_some_and(|a| Some(a) == b.as_f64()),
        _ => a == b,
    };
    for block in current {
        let prop = |name| block.get("props").and_then(|p| p.get(name));
        let config = prop("config").filter(|v| !v.is_null());
        if !truthy(prop("databaseId")) && !truthy(prop("viewId")) && config.is_none_or(|v| v.as_str() == Some("{}")) {
            continue;
        }
        if old.iter().any(|b| {
            same(b.get("id"), block.get("id"))
                && ["databaseId", "viewId", "config"]
                    .iter()
                    .all(|name| same(b.get("props").and_then(|p| p.get(name)), prop(name)))
        }) {
            continue;
        }
        let id = js_string(prop("databaseId"));
        let database =
            if krnl_core::id::is_id_of(&id, Table::Databases) { w.get(Table::Databases, &id)? } else { None };
        let database = match database {
            Some(database)
                if !truthy(database.get("archived"))
                    && database.get("workspaceId") == me.get("workspaceId")
                    && access(ctx, w, me).can(&Place::of(&database), Feature::Docs, Level::View)? =>
            {
                database
            }
            _ => return Err(AppError::app("forbidden", "You cannot link this database")),
        };
        let view_id = js_string(prop("viewId"));
        let view = if krnl_core::id::is_id_of(&view_id, Table::DatabaseViews) {
            super::databases::referenced_view(w, &id, &view_id, me)?
        } else {
            None
        };
        if view.is_none_or(|view| view.get("databaseId") != database.get("_id") || !visible_view(&view, me)) {
            return Err(AppError::app("not_found", "No such view"));
        }
        let text = match prop("config") {
            Some(Value::String(text)) => text.as_str(),
            None => "{}",
            Some(_) => "",
        };
        let config: Value =
            serde_json::from_str(text).map_err(|_| AppError::app("bad_request", "Invalid linked view settings"))?;
        validate_config(database.get("properties").unwrap_or(&Value::Null), &config)?;
        prepare_local_computed(ctx, w, me, &Value::Object(database), &config)?;
    }
    Ok(())
}

/// A write of a whole page, worked out from the page as it was read. The writer is not needed for
/// it: `accept_edit` only has to know that the page is still the one it was read from.
pub(crate) struct Edit {
    before: Node,
    previous: Vec<Value>,
    /// The rows and the version of the page it was worked out from.
    rows: Vec<String>,
    version: i64,
    steps: Vec<String>,
    /// Whether it only adds at the end, so it does not depend on what the page says.
    append: bool,
    page: Shown,
    update: String,
}

impl Edit {
    pub(crate) fn new(live: Live, incoming: &Node, append: bool) -> AppResult<Self> {
        let (steps, accepted) = write_steps_for(&live.doc, incoming, append)?;
        check_steps(&steps)?;
        let (before, version, rows) = (live.doc.clone(), live.version, live.rows.clone());
        let Some(update) = doc_content::update_to(Some(live), &accepted) else {
            return Err(check_made(accepted).err().unwrap_or_else(doc_content::not_storable));
        };
        let (previous, page) = (document_blocks(&before)?, Shown::of(&accepted)?);
        Ok(Self { before, previous, rows, version, steps, append, page, update })
    }
}

// TS: hub/convex/prosemirror.ts:331 acceptSteps. The steps are the core's own and `edit` holds the
// page they made, so they are not applied a second time.
#[allow(clippy::too_many_arguments, reason = "Keeps acceptSteps's transaction inputs together")]
fn accept_edit(
    ctx: &Ctx,
    w: &Write,
    row: &Doc,
    me: &Doc,
    edit: Edit,
    reason: Option<&str>,
    client_id: &Value,
    options: RecordOptions,
) -> AppResult<DocumentResult> {
    check_linked_blocks(ctx, w, me, &edit.page.blocks, &edit.previous)?;
    let doc_id = str_of(row, "_id");
    // A restore puts back what the page showed before, which was checked when it was written.
    // TS: hub/convex/prosemirror.ts:347
    if options.kind != Some(RevisionKind::Restore) {
        files_access::check_file_links(ctx, w, doc_id, &edit.page.blocks, &edit.previous)?;
    }
    let version = edit.version + edit.steps.len() as i64;
    let group = StepGroup { steps: &edit.steps, client_id, request_id: None };
    doc_content::write_group(w, doc_id, str_of(row, "workspaceId"), edit.update, group)?;
    if !truthy(row.get("revision")) {
        record_document(
            ctx,
            w,
            doc_id,
            str_of(row, "updatedBy"),
            Some("Before tracked edits"),
            Some(&Shown::of(&edit.before)?),
            RecordOptions::default(),
        )?;
    }
    let revision = record_document(
        ctx,
        w,
        doc_id,
        str_of(me, "_id"),
        Some(reason.unwrap_or("agent edit")),
        Some(&edit.page),
        RecordOptions { kind: Some(options.kind.unwrap_or(RevisionKind::Edit)), restored_from: options.restored_from },
    )?;
    Ok(result_for(edit.page, revision, version))
}

/// The client id of an edit that came through the API and not from an open page. An AI's is `agent:`, its member, and
/// the app a person connected (`agent:mem_1:Claude`). A person's own, such as bringing an old version back, is
/// `person:`. An open page reads it to say whose words just arrived (hub/src/docs/carets.ts).
fn written_by(member: &Doc, app: Option<&str>) -> Value {
    let id = str_of(member, "_id");
    json!(match app {
        Some(app) => format!("agent:{id}:{app}"),
        None if str_of(member, "kind") == "agent" => format!("agent:{id}"),
        None => format!("person:{id}:api"),
    })
}

/// An open page's client id names who is typing: `person:`, their member and the tab. Others see that name at the
/// caret, so it may only be the name of whoever sent it.
fn own_client_id(client_id: &Value, me: &Doc) -> AppResult<()> {
    let id = client_id.as_str().unwrap_or_default();
    let member = id.strip_prefix("person:").map(|rest| rest.split(':').next().unwrap_or_default());
    if id.starts_with("agent:") || member.is_some_and(|member| member != str_of(me, "_id")) {
        return Err(AppError::app("bad_request", "clientId names someone else"));
    }
    Ok(())
}

/// TS: hub/convex/prosemirror.ts:397 and docsNode.ts:70-71: one whole blockGroup replacement.
/// Nonempty blockGroup content fits trivially, so ProseMirror never calls its Fitter here.
pub(crate) fn replace_step(doc: &Node, incoming: &Node, append: bool) -> AppResult<(String, Node)> {
    let group = doc.first_child().expect("parseDocument checks the blockGroup");
    let incoming = incoming.first_child().expect("blocksNode and parseDocument check the blockGroup");
    let end = 1 + group.content.size();
    let from = if append { end } else { 1 };
    let nodes = incoming.content.iter().map(Node::to_json_string).collect::<Vec<_>>().join(",");
    let text = format!(r#"{{"stepType":"replace","from":{from},"to":{end},"slice":{{"content":[{nodes}]}}}}"#);
    let mut de = serde_json::Deserializer::from_str(&text);
    de.disable_recursion_limit();
    let json = Value::deserialize(&mut de).map_err(|e| AppError::Internal(e.into()))?;
    let step = Step::from_json(&json).map_err(|e| AppError::Internal(e.into()))?;
    let mut transform = Transform::new(doc.clone());
    transform.step(&step).map_err(|e| AppError::Internal(e.into()))?;
    Ok((text, transform.doc))
}

/// What to send so the page says what `incoming` says: the smallest edit, so whoever has the page open keeps their
/// caret, their undo history and what they are typing. The whole page is replaced only when it changed all over.
pub(crate) fn write_steps_for(doc: &Node, incoming: &Node, append: bool) -> AppResult<(Vec<String>, Node)> {
    let found = if append { None } else { smallest_edit(doc, incoming).map_err(|e| AppError::Internal(e.into()))? };
    match found {
        // A write that changes nothing is still kept in the page's history, as it always was.
        Some((steps, doc)) if steps.is_empty() => Ok((vec![r#"{"stepType":"replace","from":1,"to":1}"#.into()], doc)),
        Some(edit) => Ok(edit),
        None => replace_step(doc, incoming, append).map(|(step, doc)| (vec![step], doc)),
    }
}

// TS: hub/convex/prosemirror.ts:373 commitPreparedDocument
pub(crate) fn commit_prepared_document(ctx: &Ctx, w: &Write, me: &Doc, a: Value) -> AppResult<DocumentResult> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Args {
        doc_id: String,
        content: String,
        #[serde(default, deserialize_with = "optional")]
        expected_revision: Option<f64>,
        #[serde(default, deserialize_with = "optional")]
        base_version: Option<f64>,
        #[serde(default, deserialize_with = "optional")]
        reason: Option<String>,
        #[serde(default, deserialize_with = "optional")]
        kind: Option<RestoreKind>,
    }
    let a: Args = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if a.expected_revision.is_none() && a.base_version.is_none() {
        return Err(AppError::app("bad_request", "Replacement requires expectedRevision or baseVersion"));
    }
    settle_edits(ctx, w, &a.doc_id)?;
    let row = w.get(Table::Docs, &a.doc_id)?;
    let member = w.get(Table::Members, str_of(me, "_id"))?;
    let (row, member) = match (row, member) {
        (Some(row), Some(member))
            if !truthy(row.get("archived"))
                && !truthy(member.get("removed"))
                && member.get("workspaceId") == row.get("workspaceId") =>
        {
            (row, member)
        }
        _ => return Err(AppError::app("not_found", "No such doc")),
    };
    let ac = access(ctx, w, &member);
    if ac.at(&ac.doc_place(&row, None)?)?.docs < Level::Edit {
        return Err(AppError::app("forbidden", "You cannot edit this doc"));
    }
    let live = live_document(w, &a.doc_id)?;
    expect_current(revision_of(&row), live.version, a.expected_revision, a.base_version)?;
    accept_edit(
        ctx,
        w,
        &row,
        &member,
        Edit::new(live, &parse_document(&a.content)?, false)?,
        a.reason.as_deref(),
        &written_by(&member, None),
        RecordOptions { kind: a.kind.map(|_| RevisionKind::Restore), ..Default::default() },
    )
}

// TS: hub/convex/prosemirror.ts:416 initializeDocument
pub(crate) fn initialize_document(
    ctx: &Ctx,
    w: &Write,
    doc_id: &str,
    created_by: &str,
    content: &str,
    reason: &str,
    kind: RevisionKind,
) -> AppResult<DocumentResult> {
    let row = w.get(Table::Docs, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?;
    if doc_content::latest_version(w, doc_id)?.is_some() {
        let live = live_document(w, doc_id)?;
        let page = Shown::of(&live.doc)?;
        let revision = if truthy(row.get("revision")) {
            revision_of(&row).unwrap_or(0)
        } else {
            record_document(
                ctx,
                w,
                doc_id,
                created_by,
                Some(reason),
                Some(&page),
                RecordOptions { kind: Some(kind), ..Default::default() },
            )?
        };
        return Ok(result_for(page, revision, live.version));
    }
    if revision_of(&row).unwrap_or(0) != 0 {
        return Err(AppError::app("conflict", "Document already has content history"));
    }
    let accepted = parse_document(content)?;
    let creator = w.get(Table::Members, created_by)?.ok_or_else(|| AppError::app("not_found", "No such member"))?;
    let page = Shown::of(&accepted)?;
    check_linked_blocks(ctx, w, &creator, &page.blocks, &[])?;
    // A restore puts back what the page showed before, which was checked when it was written.
    // TS: hub/convex/prosemirror.ts:443
    if kind != RevisionKind::Restore {
        files_access::check_file_links(ctx, w, doc_id, &page.blocks, &[])?;
    }
    doc_content::write_content(w, doc_id, str_of(&row, "workspaceId"), None, &accepted, 1)?;
    let revision = record_document(
        ctx,
        w,
        doc_id,
        created_by,
        Some(reason),
        Some(&page),
        RecordOptions { kind: Some(kind), ..Default::default() },
    )?;
    Ok(result_for(page, revision, 1))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RestoreKind {
    Restore,
}

/// The row of a page its caller may use, with any typing that was waiting recorded first.
fn open_document(ctx: &Ctx, w: &Write, id: &str, edit: bool, caller: &DocumentCaller) -> AppResult<Doc> {
    let allowed = document_access(ctx, w, id, edit, caller, None)?;
    Ok(if settle_edits(ctx, w, id)?.is_some() {
        page_row(w, id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?
    } else {
        allowed.doc
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AuthorizeArgs {
    doc_id: String,
    #[serde(flatten)]
    caller: DocumentCaller,
}

// TS: hub/convex/prosemirror.ts:507 authorizeDocument, for a reader. `editable_document` is for a writer.
pub(crate) fn authorize_document(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: AuthorizeArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let doc = open_document(ctx, w, &a.doc_id, false, &a.caller)?;
    let live = live_document(w, &a.doc_id)?;
    let mut document = result_for(Shown::of(&live.doc)?, revision_of(&doc).unwrap_or(0), live.version);
    if let Some((token, handle)) = shared_write_base(w, &doc)? {
        document.base_token = Some(token);
        document.base_version = handle;
    }
    let mut result = document.into_json();
    result["doc"] = json!(w.get(Table::Docs, &a.doc_id)?);
    result["content"] = json!(live.doc.to_json_string());
    Ok(result)
}

/// The page a write starts from. It is worked out from `stored` once the writer is free again.
pub(crate) struct Editable {
    /// None when the page is still the one the caller has.
    pub stored: Option<Stored>,
    /// In a shared workspace, the handle that stands for the page's version.
    pub handle: Option<i64>,
}

// TS: hub/convex/prosemirror.ts:507 authorizeDocument, for a writer. `known` is the page as an
// earlier call read it.
pub(crate) fn editable_document(
    ctx: &Ctx,
    w: &Write,
    doc_id: &str,
    caller: &DocumentCaller,
    known: Option<&Live>,
) -> AppResult<Editable> {
    let doc = open_document(ctx, w, doc_id, true, caller)?;
    let stored = match known {
        Some(live) if doc_content::unchanged(w, doc_id, &live.rows)? => None,
        _ => Some(Stored::read(w, doc_id)?),
    };
    Ok(Editable { stored, handle: shared_write_base(w, &doc)?.map(|(_, handle)| handle) })
}

/// What a write asks of the page it lands on, and what its history says of it.
#[derive(Default)]
pub(crate) struct Commit {
    pub expected_revision: Option<f64>,
    pub base_version: Option<f64>,
    pub reason: Option<String>,
    pub kind: Option<RestoreKind>,
    pub restored_from: Option<f64>,
}

// TS: hub/convex/prosemirror.ts:525 commitDocument. `handle` is `Editable`'s.
pub(crate) fn commit_document(
    ctx: &Ctx,
    w: &Write,
    doc_id: &str,
    caller: &DocumentCaller,
    a: &Commit,
    edit: Edit,
    handle: Option<i64>,
) -> AppResult<Value> {
    let allowed = document_access(ctx, w, doc_id, true, caller, Some(w))?;
    settle_edits(ctx, w, doc_id)?;
    let doc = page_row(w, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?;
    let shared = shared_write_base(w, &doc)?;
    let base = match &shared {
        Some((_, now)) => {
            let exact = match a.base_version {
                Some(base) => base == *now as f64,
                // Only an unguarded append may land without naming the page it was written for.
                None => edit.append && a.expected_revision.is_none() && a.kind.is_none() && handle == Some(*now),
            };
            if !exact {
                return Err(changed());
            }
            None
        }
        None => a.base_version,
    };
    expect_current(revision_of(&doc), edit.version, a.expected_revision, base)?;
    if !doc_content::unchanged(w, doc_id, &edit.rows)? {
        return Err(changed());
    }
    let mut written = accept_edit(
        ctx,
        w,
        &doc,
        &allowed.me,
        edit,
        a.reason.as_deref(),
        &written_by(&allowed.me, allowed.app.as_deref()),
        RecordOptions { kind: a.kind.as_ref().map(|_| RevisionKind::Restore), restored_from: a.restored_from },
    )?;
    if let Some((token, handle)) = shared_write_base(w, &doc)? {
        written.base_token = Some(token);
        written.base_version = handle;
    }
    Ok(written.into_json())
}

fn changed() -> AppError {
    AppError::app("conflict", CHANGED)
}

// TS: hub/convex/prosemirror.ts:551 initialize
pub(crate) fn initialize(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Args {
        doc_id: String,
        content: String,
    }
    let a: Args = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let Some(doc) = w.get(Table::Docs, &a.doc_id)? else { return Ok(Value::Null) };
    let creator = str_of(&doc, "createdBy");
    let made = initialize_document(ctx, w, &a.doc_id, creator, &a.content, "created", RevisionKind::Created)?;
    Ok(made.into_json())
}

// TS: hub/convex/prosemirror.ts:230 SETTLE_MS. How long a person's typing waits before the page
// row, its revision and a snapshot catch up.
pub const SETTLE_MS: f64 = 2_000.0;

// TS: hub/convex/prosemirror.ts:288 acceptTyping. A person's keystroke batch: checked and stored as
// steps now, recorded in the page row and its history once the typing settles (SETTLE_MS). One
// person's typing is recorded as theirs: another person's batch starts a run of their own, and
// `settle_edits` records each author.
fn accept_typing(ctx: &Ctx, w: &Write, row: &Doc, me: &Doc, live: Live, group: StepGroup<'_>) -> AppResult<()> {
    if group.steps.is_empty() {
        return Ok(());
    }
    let accepted = transform_steps(&live.doc, group.steps)?;
    let (blocks, previous) = (document_blocks(&accepted)?, document_blocks(&live.doc)?);
    check_linked_blocks(ctx, w, me, &blocks, &previous)?;
    let doc_id = str_of(row, "_id");
    files_access::check_file_links(ctx, w, doc_id, &blocks, &previous)?;
    let mut waiting = waiting_typing(w, doc_id)?;
    let mine = |run: &Doc| run.get("memberId") == me.get("_id");
    if waiting.last().is_some_and(|run| !mine(run)) {
        // Two cases are recorded before this batch. When the last typist changed who the page names,
        // the notice must come from them. In a shared workspace, rows from another device can move
        // the versions that say where a run ends.
        let recorded = w.get(Table::Docs, doc_id)?;
        if doc_content::shared_workspace(w, str_of(row, "workspaceId"))?
            || !super::doc_mentions::names_the_same(recorded.as_ref().and_then(|d| d.get("blocks")), &previous)
        {
            settle_edits(ctx, w, doc_id)?;
            waiting.clear();
        }
    }
    // A page written before revisions existed keeps its prior content as revision 1.
    if !truthy(page_row(w, doc_id)?.as_ref().and_then(|d| d.get("revision"))) {
        record_document(
            ctx,
            w,
            doc_id,
            str_of(row, "updatedBy"),
            Some("Before tracked edits"),
            Some(&Shown::of(&live.doc)?),
            RecordOptions::default(),
        )?;
    }
    let from = live.version;
    // The component's submitSteps is always 'synced' here: the live read and this write share one
    // transaction.
    let update = doc_content::update_to(Some(live), &accepted).ok_or_else(doc_content::not_storable)?;
    doc_content::write_group(w, doc_id, str_of(row, "workspaceId"), update, group)?;
    if waiting.last().is_some_and(mine) {
        return Ok(());
    }
    let edit_id = w.insert(
        Table::DocEdits,
        fields(json!({
            "docId": doc_id, "workspaceId": row["workspaceId"], "memberId": me["_id"], "fromVersion": from,
        })),
    )?;
    // The first run's job records every run that waits by then.
    if waiting.is_empty() {
        crate::scheduler::run_after(w, SETTLE_MS, "prosemirror:settle", json!({ "docId": doc_id, "editId": edit_id }))?;
    }
    Ok(())
}

/// TS: hub/convex/prosemirror.ts:456 checkRead, which the component's sync queries run before they
/// answer: documentAccess for the signed-in member.
fn check_read(ctx: &Ctx, r: &Read, id: &str) -> AppResult<Visible<()>> {
    check_page(ctx, r, id).map(|seen| seen.map(|_| ()))
}

fn check_page(ctx: &Ctx, r: &Read, id: &str) -> AppResult<Visible<Doc>> {
    let allowed = document_access(ctx, r, id, false, &DocumentCaller::default(), None)?;
    check(&viewer_for(&allowed.me), allowed.doc, &in_workspace)
        .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotArgs {
    id: String,
    #[serde(default, deserialize_with = "optional")]
    version: Option<f64>,
}

// TS: hub/convex/prosemirror.ts:463 getSnapshot: the component's syncApi getSnapshot
// (src/client/index.ts:222), then its lib.ts:124 getSnapshot.
fn get_snapshot(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: SnapshotArgs = args(a)?;
    let seen = check_read(ctx, r, &a.id)?;
    let answer = snapshot_at(r, &a.id, a.version)?;
    Ok(seen.map(|()| answer))
}

/// The version of today's newest snapshot of a page whose version is `latest`. Today takes a
/// snapshot of every change as it is made, except typing, whose snapshot waits for it to settle. So
/// while typing waits, the newest snapshot is where that typing began (its docEdits row's
/// fromVersion); otherwise it is the live page.
fn newest_snapshot(r: &Read, id: &str, latest: i64) -> AppResult<f64> {
    let range = Index::get(Table::DocEdits, "by_docId")?.eq("docId", id);
    Ok(take_rows(r.walk(&range, Order::Asc, None)?, usize::MAX)
        .iter()
        .filter_map(|edit| edit.get("fromVersion").and_then(Value::as_f64))
        .fold(latest as f64, f64::min))
}

/// TS: the component's getSteps, with the newest snapshot's version that its retention needs.
fn steps_after(r: &Read, id: &str, after: f64) -> AppResult<(Vec<String>, Vec<Value>)> {
    let rows = doc_content::rows(r, id)?;
    let snapshot = match doc_content::version_of(id, &rows)? {
        Some(latest) => newest_snapshot(r, id, latest)?,
        None => f64::NEG_INFINITY,
    };
    doc_content::steps_after(id, &rows, after, snapshot)
}

/// Today's newest snapshot at or before `version`. Today keeps the original snapshot and the newest
/// one (submitSnapshot with pruneSnapshots).
fn snapshot_at(r: &Read, id: &str, version: Option<f64>) -> AppResult<Value> {
    let none = || Ok(json!({ "content": null }));
    let rows = doc_content::rows(r, id)?;
    let Some(latest) = doc_content::version_of(id, &rows)? else { return none() };
    let newest = newest_snapshot(r, id, latest)?;
    let target = match version {
        Some(version) if version < newest => match doc_content::first_version(id, &rows)? {
            Some(first) if first as f64 <= version => first as f64,
            _ => return none(),
        },
        _ => newest,
    };
    let Some(live) = doc_content::content_through(r, id, &rows, target)? else { return none() };
    Ok(json!({ "content": live.doc.to_json_string(), "version": live.version }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IdArgs {
    id: String,
}

// TS: hub/convex/prosemirror.ts:463 latestVersion: the component's syncApi latestVersion
// (src/client/index.ts:260), then its lib.ts:55 latestVersion.
fn latest_version(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: IdArgs = args(a)?;
    let seen = check_read(ctx, r, &a.id)?;
    let version = doc_content::latest_version(r, &a.id)?;
    Ok(seen.map(|()| json!(version)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepsArgs {
    id: String,
    version: f64,
}

// TS: hub/convex/prosemirror.ts:463 getSteps: the component's syncApi getSteps
// (src/client/index.ts:271), then its lib.ts:219 getSteps.
fn get_steps(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: StepsArgs = args(a)?;
    let seen = check_page(ctx, r, &a.id)?;
    require_standalone(r, seen.get())?;
    let (steps, client_ids) = steps_after(r, &a.id, a.version)?;
    let version = js_number(a.version + steps.len() as f64);
    Ok(seen.map(|_| json!({ "steps": steps, "clientIds": client_ids, "version": version })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubmitSnapshotArgs {
    id: String,
    version: f64,
    content: String,
}

// TS: hub/convex/prosemirror.ts:467 submitSnapshot. The server snapshots a page itself, so a
// client's snapshot would only write the whole page again. It is checked and not stored.
fn submit_snapshot(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SubmitSnapshotArgs = args(a)?;
    let allowed = document_access(ctx, w, &a.id, true, &DocumentCaller::default(), None)?;
    require_standalone(w, &allowed.doc)?;
    let live = live_document(w, &a.id)?;
    if a.version != live.version as f64 || parse_document(&a.content)?.to_json_string() != live.doc.to_json_string() {
        return Err(AppError::app("conflict", "Snapshot does not match the live document"));
    }
    Ok(Value::Null)
}

/// `v.union(v.string(), v.number())`, the component's vClientId.
fn client_id<'de, D: Deserializer<'de>>(d: D) -> Result<Value, D::Error> {
    match Value::deserialize(d)? {
        Value::String(text) => Ok(Value::String(text)),
        Value::Number(n) => Ok(js_number(n.as_f64().unwrap_or(f64::NAN))),
        other => Err(D::Error::custom(format!("clientId must be a string or a number, not {other}"))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubmitStepsArgs {
    id: String,
    version: f64,
    #[serde(deserialize_with = "client_id")]
    client_id: Value,
    steps: Vec<String>,
}

// TS: hub/convex/prosemirror.ts:481 submitSteps
fn submit_steps(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SubmitStepsArgs = args(a)?;
    let allowed = document_access(ctx, w, &a.id, true, &DocumentCaller::default(), None)?;
    require_standalone(w, &allowed.doc)?;
    own_client_id(&a.client_id, &allowed.me)?;
    valid_version(Some(a.version))?;
    let live = live_document(w, &a.id)?;
    if a.version < 1.0 || a.version > live.version as f64 {
        return Err(AppError::app("conflict", "Invalid document step version"));
    }
    if a.version < live.version as f64 {
        let (steps, client_ids) = steps_after(w, &a.id, a.version)?;
        return Ok(json!({ "status": "needs-rebase", "steps": steps, "clientIds": client_ids }));
    }
    let group = StepGroup { steps: &a.steps, client_id: &a.client_id, request_id: None };
    accept_typing(ctx, w, &allowed.doc, &allowed.me, live, group)?;
    Ok(json!({ "status": "synced" }))
}

fn require_standalone(r: &Read, doc: &Doc) -> AppResult<()> {
    if doc_content::shared_workspace(r, str_of(doc, "workspaceId"))? {
        return Err(AppError::app("conflict", "This document requires a native editor base token"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeReadArgs {
    id: String,
    #[serde(default, deserialize_with = "optional")]
    base_token: Option<String>,
}

fn native_read(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: NativeReadArgs = args(a)?;
    let page = check_page(ctx, r, &a.id)?;
    let answer = if doc_content::shared_workspace(r, str_of(page.get(), "workspaceId"))? {
        native_changes(&NativeHistory::read(r, &a.id)?, a.base_token.as_deref())?
    } else {
        json!({ "kind": "standalone" })
    };
    Ok(page.map(|_| answer))
}

fn native_changes(history: &NativeHistory, base: Option<&str>) -> AppResult<Value> {
    let live = history.ready()?;
    if live.is_none() && history.has_updates() {
        return Ok(native_waiting(history));
    }
    if let (Some(live), Some(base)) = (&live, base) {
        if let Some((steps, client_ids)) = history.continuation(base) {
            return Ok(json!({
                "kind": "steps", "baseToken": history.token, "version": live.version,
                "steps": steps, "clientIds": client_ids,
            }));
        }
    }
    let (content, version) = live.map_or((None, 0), |live| (Some(live.doc.to_json_string()), live.version));
    Ok(json!({ "kind": "snapshot", "baseToken": history.token, "version": version, "content": content }))
}

fn native_waiting(history: &NativeHistory) -> Value {
    json!({ "kind": "waiting", "baseToken": history.token })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeSubmitArgs {
    id: String,
    base_token: String,
    request_id: String,
    #[serde(deserialize_with = "client_id")]
    client_id: Value,
    steps: Vec<String>,
}

fn native_submit(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: NativeSubmitArgs = args(a)?;
    let allowed = document_access(ctx, w, &a.id, true, &DocumentCaller::default(), None)?;
    if !doc_content::shared_workspace(w, str_of(&allowed.doc, "workspaceId"))? {
        return Err(AppError::app("conflict", "This document uses the standalone editor"));
    }
    own_client_id(&a.client_id, &allowed.me)?;
    if !native_id(&a.request_id) || a.steps.is_empty() {
        return Err(AppError::app("bad_request", "A native step request needs an ID and at least one step"));
    }
    let history = NativeHistory::read(w, &a.id)?;
    if let Some(token) = history.receipt(&a.request_id, &a.base_token, &a.steps, &a.client_id)? {
        return Ok(json!({ "kind": "accepted", "baseToken": token }));
    }
    if a.base_token != history.token {
        return native_changes(&history, Some(&a.base_token));
    }
    let Some(live) = history.ready()? else {
        return Ok(native_waiting(&history));
    };
    let group = StepGroup { steps: &a.steps, client_id: &a.client_id, request_id: Some(&a.request_id) };
    accept_typing(ctx, w, &allowed.doc, &allowed.me, live, group)?;
    let current = NativeHistory::read(w, &a.id)?;
    Ok(json!({ "kind": "accepted", "baseToken": current.token }))
}

fn native_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn native_draft_prefix(ctx: &Ctx, r: &Read, id: &str) -> AppResult<(String, String)> {
    let allowed = document_access(ctx, r, id, false, &DocumentCaller::default(), None)?;
    if !doc_content::shared_workspace(r, str_of(&allowed.doc, "workspaceId"))? {
        return Err(AppError::app("conflict", "This document uses the standalone editor"));
    }
    let user = str_of(&allowed.me, "userId").to_owned();
    id_arg(&user, Table::Users, "userId")?;
    Ok((format!("native_doc_draft_v1:{user}:{id}:"), user))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeDraftRead {
    id: String,
    #[serde(default, deserialize_with = "optional")]
    session: Option<String>,
}

fn native_drafts(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: NativeDraftRead = args(a)?;
    let page = check_page(ctx, r, &a.id)?;
    let (prefix, user) = native_draft_prefix(ctx, r, &a.id)?;
    let data = (|| -> anyhow::Result<Value> {
        if let Some(session) = &a.session {
            use krnl_store::rusqlite::OptionalExtension;
            anyhow::ensure!(native_id(session), "invalid native editing session");
            let draft: Option<String> = r
                .conn()
                .query_row("select value from meta where key = ?1", [format!("{prefix}{session}")], |row| row.get(0))
                .optional()?;
            return Ok(json!({ "user": user, "draft": draft, "sessions": [] }));
        }
        let mut query = r.conn().prepare_cached("select key from meta where key >= ?1 and key < ?2 order by key")?;
        let keys = query.query_map((&prefix, format!("{prefix}~")), |row| row.get::<_, String>(0))?;
        let sessions = keys
            .map(|key| {
                let key = key?;
                Ok(key[prefix.len()..].to_owned())
            })
            .collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
        Ok(json!({ "user": user, "sessions": sessions, "draft": null }))
    })()?;
    Ok(page.map(|_| data))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NativeDraftWrite {
    id: String,
    session: String,
    #[serde(deserialize_with = "Option::deserialize")]
    draft: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    previous: Option<String>,
}

fn native_save_draft(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: NativeDraftWrite = args(a)?;
    let (prefix, _) = native_draft_prefix(ctx, w, &a.id)?;
    if !native_id(&a.session) {
        return Err(AppError::app("bad_request", "Invalid native editing session"));
    }
    let key = format!("{prefix}{}", a.session);
    if let Some(draft) = a.draft {
        let parsed: Value = serde_json::from_str(&draft)?;
        if parsed.get("format") != Some(&json!(1)) {
            return Err(AppError::app("bad_request", "Unknown document draft format"));
        }
        w.conn()
            .execute(
                "insert into meta (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
                (key, draft),
            )
            .map_err(anyhow::Error::from)?;
    } else {
        w.conn()
            .execute("delete from meta where key = ?1 and (?2 is null or value = ?2)", (key, a.previous))
            .map_err(anyhow::Error::from)?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;

// TS: hub/convex/documentEditing.test.ts:214, the first document seed.
#[cfg(test)]
#[test]
fn first_document_seed_preserves_a_successor_saved_before_initialization() {
    use crate::functions::world::World;

    let w = World::new("seed-preserves-successor");
    let create = |title| w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": title }));
    let original = create("Original");
    let successor = create("Successor");
    let details = || w.ok(&w.owner, "knowledge:details", json!({ "docId": original }));
    assert!(details()["doc"].get("revision").is_none());
    w.ok(&w.owner, "knowledge:updateMetadata", json!({ "docId": original, "supersededBy": successor }));
    assert_eq!(details()["successor"]["_id"], successor);
    for job in crate::scheduler::run_due(&w.app, now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    let seeded = details();
    assert_eq!(seeded["successor"]["_id"], successor);
    assert_eq!(seeded["doc"]["supersededBy"], successor);
    assert_eq!(seeded["doc"]["revision"], 1);
    assert_eq!(seeded["doc"]["status"], "draft");
}
