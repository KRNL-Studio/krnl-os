//! A page's details and review status (knowledge.ts:770 updateMetadataFor), and where it sits in
//! the page tree (knowledge.ts:858 moveFor).

use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};

use krnl_core::access::{check, Viewer};
use krnl_core::id::is_id_of;
use krnl_core::managed_refs::{parse_url, ManagedUrl};
use krnl_core::sync_types::{
    Change, Feature as SyncFeature, Field, Place as SyncPlace, RowOrigin, Scope, TransactionId, TypedRowId,
};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::knowledge::{review_date, tags, MAX_DOCUMENT_DEPTH};
use krnl_docs::revisions::RevisionKind;
use krnl_store::sync_authority_store::Action;
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::agents::{authority_command, authority_digest, authority_unavailable, local_authority};
use super::super::args::{args, id_arg, nullable, optional, required};
use super::super::doc_content::{self, active_sync_manifest, shared_workspace};
use super::super::doc_move_in::doc_projection;
use super::super::docs::{create_doc, CreateDocArgs};
use super::super::js::{js_len, js_number, truthy};
use super::super::prosemirror::{record_document, settle_edits, take_rows, RecordOptions};
use super::super::{fields, now_ms, str_of};
use super::page::{DocType, Status};
use super::search::shown_status;
use super::sync_metadata::{
    intent_id, replay_metadata, IntentBase, IntentFormat, IntentId, MetadataChange, MetadataField, MetadataIntent,
    MetadataReplay,
};
use super::sync_placement::{
    replay_placements, DocumentPlacement, PlacementFolder, PlacementIntent, PlacementNode, PlacementReplay,
    PlacementTree,
};
use super::{doc_human, editable, safe_integer, visible};
use crate::access::{access, assert_can_at, audience_of, is_admin, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

fn status_name(s: Status) -> &'static str {
    match s {
        Status::Draft => "draft",
        Status::InReview => "in_review",
        Status::Approved => "approved",
        Status::Superseded => "superseded",
    }
}

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// TS: knowledge.ts:62 metadataArgs, with the page's id.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MetadataArgs {
    pub doc_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub expected_revision: Option<f64>,
    /// The details version the caller last read. Metadata saves do not advance the content
    /// revision, so this is what stops a stale form from overwriting another editor's details.
    #[serde(default, deserialize_with = "optional")]
    pub expected_metadata_version: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub doc_type: Option<DocType>,
    #[serde(default, deserialize_with = "optional")]
    pub status: Option<Status>,
    #[serde(default, deserialize_with = "optional")]
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub review_due_at: Option<Option<f64>>,
    #[serde(default, deserialize_with = "nullable")]
    pub superseded_by: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub source_url: Option<Option<String>>,
}

/// TS: knowledge.ts:770 updateMetadataFor
pub(crate) fn update_metadata_for(ctx: &Ctx, w: &Write, me: &Doc, a: MetadataArgs) -> AppResult<Value> {
    update_metadata_inner(ctx, w, me, a, None)
}

fn update_metadata_inner(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: MetadataArgs,
    native: Option<MetadataEdit>,
) -> AppResult<Value> {
    let initial = editable(ctx, w, me, &a.doc_id)?;
    let shared = shared_workspace(w, str_of(&initial, "workspaceId"))?;
    match (shared, native.is_some()) {
        (true, false) => return Err(AppError::app("conflict", "Read the current metadata base token before editing")),
        (false, true) => return Err(AppError::app("unavailable", "Document sync is off")),
        _ => {}
    }
    // Typing not yet recorded is recorded first, so the revision guard covers it. The person who
    // typed it has seen it: their view from just before still counts as current.
    let settled = settle_edits(ctx, w, &a.doc_id)?;
    let doc = editable(ctx, w, me, &a.doc_id)?;
    let me_id = str_of(me, "_id");
    if let Some(expected) = a.expected_revision {
        if !safe_integer(expected) || expected < 0.0 {
            return Err(bad("Invalid document revision"));
        }
        let own_typing =
            settled.as_ref().is_some_and(|s| s.by.as_deref() == Some(me_id) && expected == s.before as f64);
        if expected != number(&doc, "revision").unwrap_or(0.0) && !own_typing {
            return Err(AppError::app(
                "conflict",
                "Document changed; review its current content before updating metadata",
            ));
        }
    }
    if let Some(expected) = a.expected_metadata_version {
        if !safe_integer(expected) || expected < 0.0 {
            return Err(bad("Invalid metadata version"));
        }
        if expected != number(&doc, "metadataVersion").unwrap_or(0.0) {
            return Err(AppError::app(
                "conflict",
                "These details changed since you opened them; review the current details before saving",
            ));
        }
    }
    let metadata_version = number(&doc, "metadataVersion").unwrap_or(0.0) + 1.0;
    let mut patch = fields(json!({
        "updatedAt": js_number(now_ms()), "updatedBy": me_id, "metadataVersion": js_number(metadata_version),
    }));
    if let Some(doc_type) = a.doc_type {
        patch.insert("docType".into(), json!(doc_type));
    }
    if let Some(t) = tags(a.tags.as_deref())? {
        patch.insert("tags".into(), json!(t));
    }
    if let Some(due) = a.review_due_at {
        // A null patch value removes the field, as `undefined` does in today's patch.
        patch.insert("reviewDueAt".into(), review_date(due)?.map(js_number).unwrap_or(Value::Null));
    }
    if let Some(url) = &a.source_url {
        if url.as_deref().is_some_and(|u| js_len(u) > 4000) {
            return Err(bad("Source URL is too long"));
        }
        patch.insert("sourceUrl".into(), url.as_ref().map(|u| json!(u)).unwrap_or(Value::Null));
    }
    let mut successor_id: Option<String> = match &a.superseded_by {
        None => doc.get("supersededBy").and_then(Value::as_str).map(str::to_owned),
        Some(s) => s.clone(),
    }
    .filter(|s| !s.is_empty());
    let validate_successor = a.superseded_by.is_some() || a.status == Some(Status::Superseded);
    let successor = match successor_id.as_deref().filter(|_| validate_successor) {
        Some(id) => super::visible_successor(w, &access(ctx, w, me), me, id)?,
        None => None,
    };
    if a.superseded_by.is_none() && a.status == Some(Status::Superseded) && successor.is_none() {
        successor_id = None;
    }
    if let Some(successor_id) = &successor_id {
        if validate_successor {
            let ac = access(ctx, w, me);
            let successor = match successor {
                Some(s) if successor_id != str_of(&doc, "_id") && !truthy(s.get("archived")) => s,
                _ => return Err(bad("Invalid successor document")),
            };
            if shared && ac.doc_place(&successor, None)? != ac.doc_place(&doc, None)? {
                return Err(bad("The successor must be in the same shared location"));
            }
            let mut seen: HashSet<String> = HashSet::from([str_of(&doc, "_id").to_owned()]);
            let mut node = successor;
            for depth in 0.. {
                let id = str_of(&node, "_id").to_owned();
                if seen.contains(&id) || depth >= MAX_DOCUMENT_DEPTH {
                    return Err(bad("Successor links cannot form a cycle"));
                }
                seen.insert(id);
                let Some(next) = node.get("supersededBy").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                    break;
                };
                node = visible(w, &ac, me, next)?.ok_or_else(|| bad("Invalid successor document"))?;
            }
        }
    }
    if a.superseded_by.is_some() {
        patch.insert("supersededBy".into(), successor_id.as_ref().map(|s| json!(s)).unwrap_or(Value::Null));
    }
    let old = doc.get("status").and_then(Value::as_str).unwrap_or("draft").to_owned();
    let next = a.status.map(status_name).unwrap_or(old.as_str()).to_owned();
    // A decision stands from the moment it is saved, so a newer one can replace it before any review.
    let decision = a.doc_type.map_or(str_of(&doc, "docType") == "decision", |t| t == DocType::Decision);
    let allowed: &[&str] = match old.as_str() {
        "draft" if decision => &["draft", "in_review", "superseded"],
        "draft" => &["draft", "in_review"],
        "in_review" if decision => &["draft", "in_review", "approved", "superseded"],
        "in_review" => &["draft", "in_review", "approved"],
        "approved" => &["approved", "draft", "superseded"],
        "superseded" => &["superseded", "draft"],
        // `allowed[old]` is undefined for any other stored status, and `.includes` throws.
        _ => {
            return Err(AppError::Internal(anyhow::anyhow!("Cannot read properties of undefined (reading 'includes')")))
        }
    };
    if !allowed.contains(&next.as_str()) {
        return Err(bad("Invalid review transition"));
    }
    if next == "superseded" && successor_id.is_none() {
        return Err(bad("Choose a successor document"));
    }
    if a.status.is_some() {
        if next == "approved" && str_of(me, "kind") != "human" {
            return Err(AppError::app("forbidden", "A person must approve a document"));
        }
        // Approving, or approving again once the review date has passed, vouches for one revision:
        // the one the person read. Without it, content replaced after they looked would be
        // approved unseen.
        let now = now_ms();
        if next == "approved" && (old != "approved" || shown_status(&doc, now) == "review_overdue") {
            if a.expected_revision.is_none() {
                return Err(bad("Approve the revision you reviewed: pass expectedRevision"));
            }
            patch.insert("reviewedAt".into(), js_number(now));
            patch.insert("reviewedBy".into(), json!(me_id));
            // A review date already passed is met by this approval, unless a new one is set with it.
            if a.review_due_at.is_none() && number(&doc, "reviewDueAt").is_some_and(|d| d <= now) {
                patch.insert("reviewDueAt".into(), Value::Null);
            }
        }
        if next == "draft" || next == "in_review" {
            patch.insert("reviewedAt".into(), Value::Null);
            patch.insert("reviewedBy".into(), Value::Null);
        }
        patch.insert("status".into(), json!(next));
    }
    if next != old {
        let record = || {
            record_document(
                ctx,
                w,
                str_of(&doc, "_id"),
                me_id,
                Some(&format!("Status: {old} → {next}")),
                None,
                RecordOptions { kind: Some(RevisionKind::Status), ..Default::default() },
            )
        };
        if shared {
            w.project_locally(|_| Ok(record()?))?;
        } else {
            record()?;
        }
    }
    if let Some(edit) = native {
        return record_metadata_intent(w, MetadataHistory::read(w, &doc)?, edit, patch);
    }
    w.patch(Table::Docs, str_of(&doc, "_id"), patch)?;
    Ok(json!({ "metadataVersion": js_number(metadata_version) }))
}

// TS: hub/convex/knowledge.ts:851 updateMetadata
pub(crate) fn update_metadata(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: MetadataArgs = args(a)?;
    check_metadata_target(&a)?;
    let me = doc_human(ctx, w, &a.doc_id)?;
    update_metadata_for(ctx, w, &me, a)
}

/// TS: knowledge.ts:857 MoveArgs
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MoveArgs {
    pub doc_id: String,
    #[serde(deserialize_with = "required")]
    pub parent_id: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub folder_id: Option<Option<String>>,
}

/// TS: knowledge.ts:858 moveFor
pub(crate) fn move_for(ctx: &Ctx, w: &Write, me: &Doc, a: MoveArgs) -> AppResult<Value> {
    move_with_scopes(ctx, w, me, a, None)
}

pub(super) fn move_with_scopes(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: MoveArgs,
    signed_scope: Option<&MoveScope<'_>>,
) -> AppResult<Value> {
    let doc = editable(ctx, w, me, &a.doc_id)?;
    if truthy(doc.get("databaseRowId")) || truthy(doc.get("databaseTemplateId")) {
        return Err(bad("A database page stays in its database"));
    }
    let ac = access(ctx, w, me);
    let origin = ac.doc_place(&doc, None)?;
    let asked_folder = a.folder_id.clone().flatten().filter(|f| !f.is_empty());
    let mut folder_id = asked_folder.clone();
    let mut parent_depth = 0;
    let parent_id = a.parent_id.clone().filter(|p| !p.is_empty());
    if let Some(parent_id) = &parent_id {
        if asked_folder.is_some() {
            return Err(bad("A child inherits its parent folder"));
        }
        let parent = visible(w, &ac, me, parent_id)?
            .filter(|p| !truthy(p.get("archived")) && p.get("projectId") == doc.get("projectId"))
            .ok_or_else(|| bad("Invalid parent document"))?;
        if truthy(parent.get("databaseRowId")) || truthy(parent.get("databaseTemplateId")) {
            return Err(bad("A database page cannot have child pages"));
        }
        let mut node = Some(parent.clone());
        let mut seen: HashSet<String> = HashSet::from([str_of(&doc, "_id").to_owned()]);
        while let Some(n) = node {
            let id = str_of(&n, "_id").to_owned();
            if seen.contains(&id) || {
                parent_depth += 1;
                parent_depth >= MAX_DOCUMENT_DEPTH
            } {
                return Err(bad("Cannot move a page inside itself or beyond the nesting limit"));
            }
            if n.get("workspaceId") != me.get("workspaceId") || n.get("projectId") != doc.get("projectId") {
                return Err(bad("Invalid parent document"));
            }
            seen.insert(id);
            node = match n.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
                Some(up) => Some(w.get(Table::Docs, up)?.ok_or_else(|| bad("Invalid parent document"))?),
                None => None,
            };
        }
        folder_id = ac.doc_place(&parent, None)?.folder_id;
    }
    if let Some(f) = &folder_id {
        let folder = if krnl_core::id::is_id_of(f, Table::Folders) { w.get(Table::Folders, f)? } else { None };
        if !folder.is_some_and(|folder| {
            folder.get("workspaceId") == me.get("workspaceId") && folder.get("projectId") == doc.get("projectId")
        }) {
            return Err(bad("Invalid folder"));
        }
    }
    let project_id = doc.get("projectId").and_then(Value::as_str).map(str::to_owned);
    let destination = Place { project_id, folder_id: folder_id.clone(), ..Place::default() };
    assert_can_at(ctx, w, me, &destination, Feature::Docs, Level::Edit, "destination")?;
    let folders = ac.folders()?;
    if !is_admin(me)
        && audience_of(&folders, origin.folder_id.as_deref()) != audience_of(&folders, folder_id.as_deref())
    {
        return Err(AppError::app("forbidden", "Ask an owner or admin to move a page between different audiences"));
    }
    // Check the whole subtree before changing its inherited location/depth. The cap is explicit.
    let mut queue = VecDeque::from([(str_of(&doc, "_id").to_owned(), parent_depth)]);
    let mut seen: HashSet<String> = HashSet::new();
    let mut subtree = Vec::new();
    let too_large = || bad("This subtree is too large to move at once");
    while let Some((id, depth)) = queue.pop_front() {
        if seen.contains(&id) {
            return Err(bad("The document hierarchy contains a cycle"));
        }
        seen.insert(id.clone());
        subtree.push(id.clone());
        if seen.len() > 1000 {
            return Err(too_large());
        }
        let range = Index::get(Table::Docs, "by_parentId")?.eq("parentId", id.as_str());
        let children = take_rows(w.walk(&range, Order::Asc, None)?, 1001);
        if children.len() > 1000 {
            return Err(too_large());
        }
        for child in children {
            if child.get("workspaceId") != me.get("workspaceId") || child.get("projectId") != doc.get("projectId") {
                return Err(bad("Invalid document hierarchy"));
            }
            if depth + 1 >= MAX_DOCUMENT_DEPTH {
                return Err(bad("The subtree would exceed the nesting limit"));
            }
            queue.push_back((str_of(&child, "_id").to_owned(), depth + 1));
        }
    }
    if shared_workspace(w, str_of(&doc, "workspaceId"))? {
        let resolve =
            signed_scope.ok_or_else(|| AppError::app("unavailable", "Signed placement policy is unavailable"))?;
        let from = resolve(&origin)?;
        let to = resolve(&destination)?;
        for scope in [&from, &to] {
            scope.validate()?;
            if scope.epoch == 0
                || scope.feature != SyncFeature::Docs
                || scope.workspace.id() != str_of(&doc, "workspaceId")
            {
                return Err(AppError::app("unavailable", "Signed document placement is unavailable"));
            }
        }
        if from.place != to.place {
            if !is_admin(me) {
                return Err(AppError::app(
                    "forbidden",
                    "Ask an owner or admin to move a page between different audiences",
                ));
            }
            return copy_across_scopes(ctx, w, me, &subtree, &destination, parent_id.as_deref());
        }
        if from != to {
            return Err(AppError::app("conflict", "The document scope changed"));
        }
        let new_location = DocumentPlacement {
            parent: parent_id.as_deref().map(|id| typed(Table::Docs, id)).transpose()?,
            folder: folder_id
                .as_deref()
                .filter(|_| parent_id.is_none())
                .map(|id| typed(Table::Folders, id))
                .transpose()?,
        };
        return write_placement(w, &doc, &destination, new_location, to, resolve);
    }
    let json_id = |id: &Option<String>| id.as_ref().map(|s| json!(s)).unwrap_or(Value::Null);
    w.patch(
        Table::Docs,
        str_of(&doc, "_id"),
        fields(json!({
            "parentId": json_id(&parent_id),
            "folderId": if parent_id.is_some() { Value::Null } else { json_id(&folder_id) },
            "updatedAt": js_number(now_ms()),
            "updatedBy": me["_id"],
        })),
    )?;
    Ok(Value::Null)
}

// TS: hub/convex/knowledge.ts:923 move
pub(crate) fn move_doc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    move_rpc(ctx, w, a, None)
}

pub(super) fn move_rpc(ctx: &Ctx, w: &Write, a: Value, scope: Option<&MoveScope<'_>>) -> AppResult<Value> {
    let a: MoveArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if let Some(p) = &a.parent_id {
        id_arg(p, Table::Docs, "parentId")?;
    }
    if let Some(Some(f)) = &a.folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = doc_human(ctx, w, &a.doc_id)?;
    move_with_scopes(ctx, w, &me, a, scope)
}

const METADATA_INTENT: &str = "syncMetadataV1:";
const METADATA_FIELDS: [(MetadataField, &str); 8] = [
    (MetadataField::DocType, "docType"),
    (MetadataField::Status, "status"),
    (MetadataField::Tags, "tags"),
    (MetadataField::ReviewDueAt, "reviewDueAt"),
    (MetadataField::SupersededBy, "supersededBy"),
    (MetadataField::SourceUrl, "sourceUrl"),
    (MetadataField::ReviewedAt, "reviewedAt"),
    (MetadataField::ReviewedBy, "reviewedBy"),
];

fn typed(table: Table, id: &str) -> AppResult<TypedRowId> {
    Ok(TypedRowId::new(table, id.to_owned())?)
}

/// The store retains shared columns independently of the displayed local projection. Read
/// eligible history so repair can recompute this checkpoint even when a cut removes a winner.
fn shared_columns(r: &Read, doc: &TypedRowId, names: &[&str]) -> AppResult<(RowOrigin, Doc)> {
    let SyncRowStateV2::Live(origin) = r.sync_row_state_v2(doc)? else {
        return Err(AppError::app("unavailable", "Document sync history is incomplete"));
    };
    let history = r.eligible_operations_v2(doc)?;
    let mut winners = BTreeMap::new();
    for entry in history.iter().filter(|entry| entry.origin == origin) {
        let (field, value) = match &entry.operation.change {
            Change::Set { field: Field::Column(field), value } => (field.as_str(), Some(value)),
            Change::Clear { field: Field::Column(field) } => (field.as_str(), None),
            _ => continue,
        };
        if names.contains(&field) {
            let rank = (entry.operation.kind, entry.operation.hlc, entry.identity.as_slice());
            if winners.get(field).is_none_or(|(old, _)| rank > *old) {
                winners.insert(field, (rank, value));
            }
        }
    }
    Ok((origin, winners.into_iter().filter_map(|(key, (_, val))| Some((key.into(), val?.clone()))).collect()))
}

fn read_intents<'a, T: serde::de::DeserializeOwned>(
    row: &'a Doc,
    prefix: &'static str,
) -> impl Iterator<Item = AppResult<(&'a str, T)>> {
    row.iter().filter_map(move |(key, value)| {
        let id = key.strip_prefix(prefix)?;
        Some(serde_json::from_value(value.clone()).map(|intent| (id, intent)).map_err(Into::into))
    })
}

struct MetadataHistory {
    row: TypedRowId,
    checkpoint: IntentId,
    initial: BTreeMap<MetadataField, MetadataChange>,
    intents: Vec<MetadataIntent>,
}

impl MetadataHistory {
    fn read(r: &Read, doc: &Doc) -> AppResult<Self> {
        let row = typed(Table::Docs, str_of(doc, "_id"))?;
        let names = METADATA_FIELDS.map(|(_, name)| name);
        let (origin, baseline) = shared_columns(r, &row, &names)?;
        let checkpoint = intent_id(b"krnl-doc-metadata-checkpoint-v1\0", &(&row, origin, &baseline))?;
        let initial = METADATA_FIELDS
            .into_iter()
            .filter_map(|(field, name)| Some((field, MetadataChange::Set(baseline.get(name)?.clone()))))
            .collect();
        let mut intents = Vec::new();
        for entry in read_intents::<MetadataIntent>(doc, METADATA_INTENT) {
            let (id, intent) = entry?;
            if intent.doc != row || hex::encode(intent.id()?) != id {
                return Err(AppError::app("conflict", "Document has an invalid metadata intent"));
            }
            if intent.base.checkpoint == checkpoint {
                intents.push(intent);
            }
        }
        Ok(Self { row, checkpoint, initial, intents })
    }

    fn replay(&self) -> AppResult<MetadataReplay> {
        Ok(replay_metadata(&self.row, self.checkpoint, &self.initial, self.intents.iter().cloned())?)
    }
}

fn base_token(base: &IntentBase) -> AppResult<String> {
    Ok(hex::encode(intent_id(b"krnl-doc-intent-base-v1\0", base)?))
}

struct MetadataEdit {
    token: String,
    resolve: BTreeSet<MetadataField>,
}

pub(super) fn native_metadata_state(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Target {
        doc_id: String,
    }
    let target: Target = args(a)?;
    id_arg(&target.doc_id, Table::Docs, "docId")?;
    let me = doc_human(ctx, r, &target.doc_id)?;
    let doc = editable(ctx, r, &me, &target.doc_id)?;
    if !shared_workspace(r, str_of(&doc, "workspaceId"))? {
        return Err(AppError::app("unavailable", "Document sync is off"));
    }
    let replay = MetadataHistory::read(r, &doc)?.replay()?;
    let mut conflicts = Doc::new();
    for (field, name) in METADATA_FIELDS {
        if let Some(candidates) = replay.conflicts.get(&field) {
            conflicts.insert(
                name.into(),
                json!(candidates
                    .iter()
                    .map(|candidate| { json!({"intent":hex::encode(candidate.intent),"change":candidate.change}) })
                    .collect::<Vec<_>>()),
            );
        }
    }
    let response = json!({
        "baseToken": base_token(&replay.base)?,
        "conflicts": conflicts,
        "waiting": !replay.waiting.is_empty(),
    });
    let shown = check(&ctx.viewer(r)?, doc, &|_: &Viewer, _: &Doc| true).ok_or_else(AppError::forbidden)?;
    Ok(shown.map(|_| response))
}

fn check_metadata_target(a: &MetadataArgs) -> AppResult<()> {
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if let Some(Some(id)) = &a.superseded_by {
        id_arg(id, Table::Docs, "supersededBy")?;
    }
    Ok(())
}

pub(super) fn native_metadata_write(ctx: &Ctx, w: &Write, mut a: Value) -> AppResult<Value> {
    let obj = a.as_object_mut().ok_or_else(|| bad("Expected metadata arguments"))?;
    let token = obj
        .remove("baseToken")
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or_else(|| bad("Pass the current metadata base token"))?;
    let resolve = obj.remove("resolve").map(serde_json::from_value).transpose()?.unwrap_or_default();
    let a: MetadataArgs = args(a)?;
    check_metadata_target(&a)?;
    let me = doc_human(ctx, w, &a.doc_id)?;
    update_metadata_inner(ctx, w, &me, a, Some(MetadataEdit { token, resolve }))
}

fn publish_metadata(w: &Write, row: &str, replay: &MetadataReplay, extra: Doc) -> AppResult<()> {
    let mut patch = extra;
    patch.extend(METADATA_FIELDS.into_iter().map(|(field, name)| {
        (
            name.into(),
            match replay.fields.get(&field) {
                Some(MetadataChange::Set(value)) => value.clone(),
                _ => Value::Null,
            },
        )
    }));
    w.project_locally(|w| w.patch(Table::Docs, row, patch))?;
    Ok(())
}

fn record_metadata_intent(
    w: &Write,
    mut history: MetadataHistory,
    edit: MetadataEdit,
    mut patch: Doc,
) -> AppResult<Value> {
    let replay = history.replay()?;
    let conflict = || AppError::app("conflict", "Metadata changed; read the current details and conflicts");
    if !replay.waiting.is_empty() || edit.token != base_token(&replay.base)? {
        return Err(conflict());
    }
    let changed = METADATA_FIELDS
        .into_iter()
        .filter_map(|(field, name)| {
            let value = patch.remove(name)?;
            let change = if value.is_null() { MetadataChange::Clear } else { MetadataChange::Set(value) };
            Some((field, change))
        })
        .collect::<BTreeMap<_, _>>();
    if changed.is_empty() && edit.resolve.is_empty() {
        let version = patch["metadataVersion"].clone();
        w.project_locally(|w| w.patch(Table::Docs, history.row.id(), patch))?;
        return Ok(json!({"baseToken":base_token(&replay.base)?,"metadataVersion":version}));
    }
    let intent = MetadataIntent {
        format: IntentFormat::V1,
        transaction: TransactionId(rand::random()),
        doc: history.row.clone(),
        base: replay.base,
        fields: changed,
        resolve: edit.resolve,
    };
    let id = intent.id()?;
    history.intents.push(intent.clone());
    let replay = history.replay()?;
    if replay.rejected.contains(&id) || replay.waiting.contains(&id) {
        return Err(conflict());
    }
    let version = patch.get("metadataVersion").cloned().unwrap_or(Value::Null);
    w.sync_atomic(|| {
        w.patch(
            Table::Docs,
            history.row.id(),
            fields(json!({(format!("{METADATA_INTENT}{}", hex::encode(id))):intent})),
        )?;
        publish_metadata(w, history.row.id(), &replay, patch)?;
        Ok(())
    })?;
    Ok(json!({"baseToken":base_token(&replay.base)?,"metadataVersion":version}))
}

/// H2 invokes this after accepting or cutting metadata operations, before publishing reads.
pub(super) fn replay_document_metadata(w: &Write, id: &str) -> AppResult<()> {
    if let Some(doc) = w.get(Table::Docs, id)? {
        let history = MetadataHistory::read(w, &doc)?;
        let replay = history.replay()?;
        publish_metadata(w, id, &replay, Doc::new())?;
    }
    Ok(())
}

const PLACEMENT_INTENT: &str = "syncPlacementV1:";
const PLACEMENT_LIMIT: usize = 2048;

/// The sync host resolves the current signed scope for an API place. A request cannot supply
/// this scope or choose its epoch. Both application and signed policy must allow a move.
pub(super) type MoveScope<'a> = dyn Fn(&Place) -> AppResult<Scope> + 'a;

fn placement_of(doc: &Doc) -> AppResult<DocumentPlacement> {
    Ok(DocumentPlacement {
        parent: doc.get("parentId").and_then(Value::as_str).map(|id| typed(Table::Docs, id)).transpose()?,
        folder: doc.get("folderId").and_then(Value::as_str).map(|id| typed(Table::Folders, id)).transpose()?,
    })
}

struct PlacementHistory {
    checkpoint: IntentId,
    tree: PlacementTree,
    intents: Vec<PlacementIntent>,
    current: BTreeMap<TypedRowId, DocumentPlacement>,
}

fn placement_history(
    r: &Read,
    destination: &Place,
    scope: &Scope,
    resolve_scope: &MoveScope<'_>,
) -> AppResult<PlacementHistory> {
    let manifest = active_sync_manifest(r)?.ok_or_else(|| AppError::app("unavailable", "Document sync is off"))?;
    let checkpoint = intent_id(b"krnl-doc-placement-checkpoint-v1\0", &(&manifest, &scope.place))?;
    let project = destination.project_id.as_deref();
    let docs = Index::get(Table::Docs, "by_workspaceId_and_projectId")?
        .eq("workspaceId", scope.workspace.id())
        .eq("projectId", project.map_or(Value::Null, |id| json!(id)));
    let rows = take_rows(r.walk(&docs, Order::Asc, None)?, PLACEMENT_LIMIT + 1);
    if rows.len() > PLACEMENT_LIMIT {
        return Err(AppError::app("unavailable", "Too many documents to replay placement in this project"));
    }
    let project = project.map(|id| typed(Table::Projects, id)).transpose()?;
    let mut tree =
        PlacementTree { workspace: scope.workspace.clone(), documents: BTreeMap::new(), folders: BTreeMap::new() };
    let mut intents = Vec::new();
    let mut current = BTreeMap::new();
    for row in rows {
        if truthy(row.get("databaseRowId")) || truthy(row.get("databaseTemplateId")) {
            continue;
        }
        let id = typed(Table::Docs, str_of(&row, "_id"))?;
        let location = placement_of(&row)?;
        current.insert(id.clone(), location);
        let (_, shared) = shared_columns(r, &id, &["parentId", "folderId"])?;
        let location = placement_of(&shared)?;
        if let Some(folder) = &location.folder {
            let folder_place = resolve_scope(&Place {
                project_id: destination.project_id.clone(),
                folder_id: Some(folder.id().to_owned()),
                row_id: None,
            })?;
            tree.folders.insert(
                folder.clone(),
                PlacementFolder { project: project.clone(), effective_place: folder_place.place },
            );
        }
        for entry in read_intents::<PlacementIntent>(&row, PLACEMENT_INTENT) {
            let (field, intent) = entry?;
            if intent.doc != id || hex::encode(intent.id()?) != field {
                return Err(AppError::app("conflict", "Document has an invalid placement intent"));
            }
            if intent.base.checkpoint == checkpoint && intent.scope.place == scope.place {
                if let Some(folder) = &intent.destination.folder {
                    let folder_place = resolve_scope(&Place {
                        project_id: destination.project_id.clone(),
                        folder_id: Some(folder.id().to_owned()),
                        row_id: None,
                    })?;
                    tree.folders.insert(
                        folder.clone(),
                        PlacementFolder { project: project.clone(), effective_place: folder_place.place },
                    );
                }
                intents.push(intent);
            }
        }
        tree.documents.insert(id, PlacementNode { project: project.clone(), location, movable: true });
    }
    // Replaying one signed scope must not reset a projection in a different audience.
    // Use the displayed parent chain so a previously projected move can be rolled back
    // even after its last admitted intent disappears.
    let matches_scope = |id: &TypedRowId| -> AppResult<bool> {
        let mut location = id;
        for _ in 0..MAX_DOCUMENT_DEPTH {
            let Some(placement) = current.get(location) else { return Ok(false) };
            if let Some(parent) = &placement.parent {
                location = parent;
                continue;
            }
            let place = if let Some(folder) = &placement.folder {
                resolve_scope(&Place {
                    project_id: destination.project_id.clone(),
                    folder_id: Some(folder.id().to_owned()),
                    row_id: None,
                })?
                .place
            } else {
                project.clone().map_or(SyncPlace::Workspace, SyncPlace::Project)
            };
            return Ok(place == scope.place);
        }
        Ok(false)
    };
    let included = current
        .keys()
        .filter_map(|id| match matches_scope(id) {
            Ok(true) => Some(Ok(id.clone())),
            Ok(false) => None,
            Err(error) => Some(Err(error)),
        })
        .collect::<AppResult<BTreeSet<_>>>()?;
    current.retain(|id, _| included.contains(id));
    Ok(PlacementHistory { checkpoint, tree, intents, current })
}

fn publish_placements(
    w: &Write,
    replay: PlacementReplay,
    current: &BTreeMap<TypedRowId, DocumentPlacement>,
) -> AppResult<()> {
    w.project_locally(|w| {
        for (row, placement) in replay.placements {
            if current.get(&row).is_some_and(|before| before != &placement) {
                w.patch(
                    Table::Docs,
                    row.id(),
                    fields(json!({
                        "parentId": placement.parent.as_ref().map(TypedRowId::id),
                        "folderId": placement.folder.as_ref().map(TypedRowId::id),
                    })),
                )?;
            }
        }
        Ok(())
    })?;
    Ok(())
}

pub(super) fn replay_document_placements(
    w: &Write,
    location: &Place,
    scope: &Scope,
    resolve_scope: &MoveScope<'_>,
) -> AppResult<Value> {
    let history = placement_history(w, location, scope, resolve_scope)?;
    let replay = replay_placements(history.tree, history.checkpoint, history.intents)?;
    let rejected = replay
        .rejected
        .iter()
        .map(|(id, reason)| json!({"intent": hex::encode(id), "reason": format!("{reason:?}")}))
        .collect::<Vec<_>>();
    publish_placements(w, replay, &history.current)?;
    Ok(json!(rejected))
}

fn write_placement(
    w: &Write,
    doc: &Doc,
    destination: &Place,
    new_location: DocumentPlacement,
    scope: Scope,
    resolve_scope: &MoveScope<'_>,
) -> AppResult<Value> {
    let PlacementHistory { checkpoint, mut tree, mut intents, current } =
        placement_history(w, destination, &scope, resolve_scope)?;
    if let Some(folder) = &new_location.folder {
        let project = destination.project_id.as_deref().map(|id| typed(Table::Projects, id)).transpose()?;
        tree.folders.insert(folder.clone(), PlacementFolder { project, effective_place: scope.place.clone() });
    }
    let previous = replay_placements(tree.clone(), checkpoint, intents.iter().cloned())?;
    let intent = PlacementIntent {
        format: IntentFormat::V1,
        transaction: TransactionId(rand::random()),
        doc: typed(Table::Docs, str_of(doc, "_id"))?,
        scope,
        base: previous.base,
        destination: new_location,
    };
    let id = intent.id()?;
    intents.push(intent.clone());
    let replay = replay_placements(tree, checkpoint, intents)?;
    if replay.waiting.contains(&id) || replay.rejected.contains_key(&id) {
        return Err(AppError::app("conflict", "Document placement changed; read the current hierarchy"));
    }
    w.sync_atomic(|| {
        w.patch(
            Table::Docs,
            intent.doc.id(),
            fields(json!({(format!("{PLACEMENT_INTENT}{}", hex::encode(id))):intent})),
        )?;
        publish_placements(w, replay, &current)?;
        Ok(())
    })?;
    Ok(Value::Null)
}

fn has_managed_reference(text: &str) -> bool {
    // URL query decoding also recognises percent-encoded paths and managed schemes.
    let decoded = url::form_urlencoded::parse(text.as_bytes())
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<String>()
        .to_ascii_lowercase();
    ["atlas:", "/docs/", "/api/storage", "storageid=", "\"storageid\"", "\"databaseid\"", "\"docid\""]
        .iter()
        .any(|prefix| decoded.contains(prefix))
}

fn managed_source_url(value: &str) -> bool {
    match parse_url(value.trim()) {
        Ok(Some(ManagedUrl::Document { id, atlas, .. })) => atlas || is_id_of(&id, Table::Docs),
        Ok(Some(ManagedUrl::Attachment { id })) => is_id_of(&id, Table::Storage),
        Ok(None) => false,
        Err(_) => true,
    }
}

fn copy_across_scopes(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    subtree: &[String],
    destination: &Place,
    parent_id: Option<&str>,
) -> AppResult<Value> {
    let pages = subtree.iter().map(|id| editable(ctx, w, me, id)).collect::<AppResult<Vec<_>>>()?;
    let mut copies = BTreeMap::<String, String>::new();
    let mut copy = || {
        for row in &pages {
            let original = str_of(row, "_id");
            if truthy(row.get("databaseRowId")) || truthy(row.get("databaseTemplateId")) {
                return Err(bad("A database page stays in its database"));
            }
            if row.keys().any(|key| key.starts_with(METADATA_INTENT)) {
                let metadata = MetadataHistory::read(w, row)?.replay()?;
                if !metadata.conflicts.is_empty() || !metadata.waiting.is_empty() {
                    return Err(AppError::app("conflict", "Resolve pending metadata changes before moving this page"));
                }
            }
            let claims = Index::get(Table::DocMedia, "by_docId")?.eq("docId", original);
            if !take_rows(w.walk(&claims, Order::Asc, None)?, 1).is_empty() {
                return Err(AppError::app(
                    "conflict",
                    "Remove attachments before moving this page to another audience",
                ));
            }
            let live = doc_content::live_content(w, original)?;
            let content = live.as_ref().map(|live| live.doc.to_json());
            let markdown = str_of(row, "markdown");
            if content.as_ref().is_some_and(|value| has_managed_reference(&value.to_string()))
                || has_managed_reference(markdown)
                || managed_source_url(str_of(row, "sourceUrl"))
                || row.get("blocks").is_some_and(|value| has_managed_reference(&value.to_string()))
            {
                return Err(AppError::app(
                    "conflict",
                    "Remove managed links before moving this page to another audience",
                ));
            }
            if live.is_none() && (!markdown.is_empty() || row.get("blocks").is_some()) {
                return Err(AppError::app("unavailable", "Document content is still being initialized"));
            }
            let new_parent = if copies.is_empty() {
                parent_id.map(str::to_owned)
            } else {
                let old_parent = str_of(row, "parentId");
                Some(copies.get(old_parent).ok_or_else(|| bad("Invalid document hierarchy"))?.clone())
            };
            let id = create_doc(
                ctx,
                w,
                me,
                CreateDocArgs {
                    project_id: destination.project_id.clone(),
                    parent_id: new_parent,
                    folder_id: destination.folder_id.clone(),
                    title: row.get("title").and_then(Value::as_str).map(str::to_owned),
                    icon: row.get("icon").and_then(Value::as_str).map(str::to_owned),
                    markdown: None,
                },
                live.is_none(),
            )?;
            if let Some(live) = live {
                doc_content::write_content(w, &id, str_of(row, "workspaceId"), None, &live.doc, 1)?;
                doc_projection::project(w, &id, &live.doc)?;
            }
            let mut metadata = Doc::new();
            for name in ["docType", "tags", "reviewDueAt", "sourceUrl", "sourceId", "sourceHash", "font"] {
                if let Some(value) = row.get(name) {
                    metadata.insert(name.into(), value.clone());
                }
            }
            if let Some(status) = row.get("status").and_then(Value::as_str) {
                metadata.insert("status".into(), json!(if status == "in_review" { status } else { "draft" }));
            }
            if !metadata.is_empty() {
                w.patch(Table::Docs, &id, metadata)?;
            }
            // Knowledge App Pages embedded in it go with it, and are reached where the copy now is.
            crate::functions::ui_pages::follow_doc(w, original, &id)?;
            copies.insert(original.to_owned(), id);
        }
        for row in &pages {
            // With fresh IDs, only links between destination copies can carry their relationship.
            if let Some(successor) = copies.get(str_of(row, "supersededBy")) {
                let mut patch = fields(json!({"supersededBy": successor}));
                if str_of(row, "status") == "superseded" {
                    patch.insert("status".into(), json!("superseded"));
                }
                w.patch(Table::Docs, &copies[str_of(row, "_id")], patch)?;
            }
        }
        for original in subtree.iter().rev() {
            w.delete(Table::Docs, original)?;
        }
        Ok(json!({"docId":copies[&subtree[0]]}))
    };
    // Transfer a bound source on the same authority that serializes imports, so the source key
    // cannot be reassigned to a different page while a peer's move is still in transit.
    if pages.iter().any(|page| page.get("sourceId").is_some_and(Value::is_string)) {
        let pin = local_authority(w, str_of(me, "workspaceId"))?.ok_or_else(authority_unavailable)?;
        let resource = format!("knowledge-source-move:{}", subtree[0]);
        let claimant = authority_digest(("knowledge-source-move-member", str_of(me, "_id")))?;
        let receipt = authority_command(
            w,
            pin,
            (rand::random(), claimant),
            resource.as_bytes(),
            Action::Control,
            (subtree, parent_id, &destination.folder_id),
            |_| copy(),
        )?;
        return Ok(receipt.reply.result);
    }
    w.sync_atomic(|| Ok(copy()?)).map_err(crate::rpc::app_error)
}

#[cfg(test)]
mod sync_writer_tests {
    use super::super::tests::{apply_docs, pair, AUTHORITY_DEVICE};
    use super::*;
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use crate::functions::world::World;
    use krnl_store::sync_authority_store::AuthorityPin;

    fn page(world: &World, project: Option<&str>, title: &str) -> String {
        let mut row = fields(json!({"workspaceId":world.ws,"title":title,"createdBy":world.me,"archived":false}));
        if let Some(project) = project {
            row.insert("projectId".into(), json!(project));
        }
        world.put(Table::Docs, Value::Object(row))
    }

    fn enable(world: &World) {
        world.app.store.write(|w| activate_shared_baseline(w, &world.ws, None, [], [7; 32])).unwrap();
    }

    #[test]
    fn shared_metadata_rejects_a_stale_token_and_resolves_a_replayed_conflict() {
        let world = World::new("metadata-intent-writer");
        let id = page(&world, None, "Metadata");
        enable(&world);
        let query = || world.ok(&world.owner, "knowledge:nativeMetadataState", json!({"docId":id}));
        let update = |token: &Value, tags: &str| {
            world.call(
                &world.owner,
                "knowledge:nativeMetadataWrite",
                json!({"docId":id,"baseToken":token,"tags":[tags]}),
            )
        };
        let first = query();
        let competing = world
            .app
            .store
            .read(|r| {
                let row = r.get(Table::Docs, &id)?.unwrap();
                let history = MetadataHistory::read(r, &row)?;
                Ok(MetadataIntent {
                    format: IntentFormat::V1,
                    transaction: TransactionId([3; 16]),
                    doc: history.row.clone(),
                    base: history.replay()?.base,
                    fields: BTreeMap::from([(MetadataField::Tags, MetadataChange::Set(json!(["offline"])))]),
                    resolve: BTreeSet::new(),
                })
            })
            .unwrap();
        update(&first["baseToken"], "online").unwrap();
        assert!(matches!(update(&first["baseToken"], "stale"), Err(AppError::App { code: "conflict", .. })));
        world
            .app
            .store
            .write(|w| {
                w.patch(
                    Table::Docs,
                    &id,
                    fields(json!({(format!("{METADATA_INTENT}{}",hex::encode(competing.id()?))):competing})),
                )?;
                replay_document_metadata(w, &id)?;
                Ok(())
            })
            .unwrap();
        let conflict = query();
        assert_eq!(conflict["conflicts"]["tags"].as_array().unwrap().len(), 2);
        world.ok(
            &world.owner,
            "knowledge:nativeMetadataWrite",
            json!({
                "docId":id,"baseToken":conflict["baseToken"],"tags":["settled"],"resolve":["tags"],
            }),
        );
        assert_eq!(query()["conflicts"], json!({}));
        let outbox = world.app.store.read(|r| r.sync_outbox_v2(0, 10)).unwrap();
        assert!(outbox.values().flatten().all(|record| record.mutation.operations.iter().all(|op| {
            matches!(&op.change, Change::Set { field: Field::Column(name), .. } if name.starts_with(METADATA_INTENT))
        })));
    }

    // A move to another audience on a shared workspace copies the doc to a new id and deletes the old one; the
    // Knowledge App Pages embedded in it go the same way (a fresh row under the copy, the old row deleted), so
    // sync admits every row and the move commits, here and on a peer.
    #[test]
    fn a_signed_move_across_audiences_takes_its_embedded_pages_as_fresh_rows() {
        let world = World::new("placement-embedded-pages");
        let project = world.ok(&world.owner, "projects:create", json!({"workspaceId":world.ws,"name":"Project"}));
        let project = project.as_str().unwrap();
        let restricted = world.ok(&world.owner, "folders:create", json!({"projectId":project,"name":"Private"}));
        let restricted = restricted.as_str().unwrap();
        world.patch(Table::Folders, restricted, json!({"restrictedTo":[world.me]}));
        let a = page(&world, Some(project), "Host");
        let spec =
            json!({"specVersion":1,"id":"notes","title":"Notes","root":{"type":"stack","id":"root","children":[]}});
        let made = world.ok(
            &world.owner,
            "uiPages:create",
            json!({"workspaceId":world.ws,"embeddedInDocId":a,"slug":"host-notes","title":"Host notes","spec":spec}),
        );
        let old_page = made["id"].as_str().unwrap().to_owned();
        let peer = pair(&world);
        world
            .app
            .store
            .write(|w| {
                let pin = AuthorityPin { workspace: [31; 32], device: AUTHORITY_DEVICE, epoch: 1 };
                w.activate_authority(pin, pin.device)
            })
            .unwrap();
        let scope_for = |place: &Place| {
            Ok(Scope {
                workspace: typed(Table::Workspaces, &world.ws)?,
                place: match &place.folder_id {
                    Some(folder) if folder == restricted => SyncPlace::RestrictedFolder(typed(Table::Folders, folder)?),
                    _ => SyncPlace::Project(typed(Table::Projects, project)?),
                },
                feature: SyncFeature::Docs,
                epoch: 1,
            })
        };
        let after =
            world.app.store.read(|r| Ok(r.sync_outbox_v2(0, 1000)?.keys().last().copied().unwrap_or(0))).unwrap();
        let result = world
            .app
            .store
            .write(|w| {
                let ctx = Ctx::new(&world.app, &world.owner);
                let me = doc_human(&ctx, w, &a)?;
                Ok(move_with_scopes(
                    &ctx,
                    w,
                    &me,
                    MoveArgs { doc_id: a.clone(), parent_id: None, folder_id: Some(Some(restricted.to_owned())) },
                    Some(&scope_for),
                )?)
            })
            .unwrap();
        let host = result["docId"].as_str().unwrap().to_owned();
        assert_ne!(host, a);
        let outbox = world.app.store.read(|r| r.sync_outbox_v2(after, 10)).unwrap();
        let (sequence, change) = outbox.last_key_value().unwrap();
        let pages: Vec<_> = change.iter().filter(|record| record.mutation.row.table() == Table::UiPages).collect();
        assert_eq!(pages.len(), 2, "one page deleted, one made");
        let gone = pages.iter().find(|record| record.mutation.row.id() == old_page).unwrap();
        assert!(gone.after.is_none());
        let fresh = pages.iter().find(|record| record.mutation.row.id() != old_page).unwrap();
        assert!(fresh.before.is_none());
        let new_page = fresh.mutation.row.id().to_owned();
        assert_eq!(fresh.after.as_ref().unwrap()["embeddedInDocId"], host);

        let (source, destination): (Vec<_>, Vec<_>) = change.iter().partition(|record| record.after.is_none());
        let mutations = |rows: Vec<&krnl_store::CapturedV2Mutation>| {
            rows.into_iter().map(|record| record.mutation.clone()).collect::<Vec<_>>()
        };
        let source_scope = scope_for(&Place::default()).unwrap();
        let dest_scope = scope_for(&Place { folder_id: Some(restricted.into()), ..Place::default() }).unwrap();
        apply_docs(&peer, dest_scope, *sequence as u64, &mutations(destination));
        apply_docs(&peer, source_scope, *sequence as u64, &mutations(source));
        for replica in [&world, &peer] {
            let (old, new) = replica
                .app
                .store
                .read(|r| Ok((r.get(Table::UiPages, &old_page)?, r.get(Table::UiPages, &new_page)?)))
                .unwrap();
            assert!(old.is_none());
            let new = new.unwrap();
            assert_eq!(
                (&new["embeddedInDocId"], &new["slug"], &new["title"]),
                (&json!(host), &json!("host-notes"), &json!("Host notes"))
            );
            assert!(new.get("projectId").is_none() && new.get("folderId").is_none());
        }
        let got = world.ok(&world.owner, "uiPages:get", json!({"pageId": new_page}));
        assert_eq!((&got["folderId"], &got["embeddedInDocId"]), (&json!(restricted), &json!(host)));
        assert_eq!(world.ok(&world.owner, "uiPages:get", json!({"pageId": old_page})), Value::Null);
    }

    #[test]
    fn signed_moves_emit_an_intent_or_disjoint_source_and_destination_mutations() {
        let world = World::new("placement-intent-writer");
        let project = world.ok(&world.owner, "projects:create", json!({"workspaceId":world.ws,"name":"Project"}));
        let project = project.as_str().unwrap();
        let restricted = world.ok(&world.owner, "folders:create", json!({"projectId":project,"name":"Private"}));
        let restricted = restricted.as_str().unwrap();
        world.patch(Table::Folders, restricted, json!({"restrictedTo":[world.me]}));
        let a = world.ok(
            &world.owner,
            "knowledge:importDocument",
            json!({
                "workspaceId":world.ws, "projectId":project, "title":"Move me", "markdown":"A live manual",
                "docType":"procedure", "tags":["field notes"], "reviewDueAt":2_000_000_000_000_i64,
                "sourceUrl":"https://example.com/manual", "sourceId":"wiki:manual", "sourceHash":"v1",
            }),
        )["docId"]
            .as_str()
            .unwrap()
            .to_owned();
        let child = page(&world, Some(project), "Keep this child");
        world.patch(
            Table::Docs,
            &a,
            json!({
                "icon":"🧭","font":"serif","status":"approved","reviewedBy":world.me,"reviewedAt":1,
                "supersededBy":child,"metadataVersion":4,
            }),
        );
        let b = page(&world, Some(project), "Parent");
        world.patch(
            Table::Docs,
            &child,
            json!({
                "parentId": a, "status":"in_review", "tags":["child"], "supersededBy":b,
            }),
        );
        let peer = pair(&world);
        world
            .app
            .store
            .write(|w| {
                let pin = AuthorityPin { workspace: [31; 32], device: AUTHORITY_DEVICE, epoch: 1 };
                w.activate_authority(pin, pin.device)
            })
            .unwrap();
        let scope_for = |place: &Place| {
            Ok(Scope {
                workspace: typed(Table::Workspaces, &world.ws)?,
                place: match &place.folder_id {
                    Some(folder) if folder == restricted => SyncPlace::RestrictedFolder(typed(Table::Folders, folder)?),
                    _ => SyncPlace::Project(typed(Table::Projects, project)?),
                },
                feature: SyncFeature::Docs,
                epoch: 1,
            })
        };
        let move_page = |replica: &World, parent: Option<String>, folder: Option<String>| {
            replica.app.store.write(|w| {
                let ctx = Ctx::new(&replica.app, &replica.owner);
                let me = doc_human(&ctx, w, &a)?;
                Ok(move_with_scopes(
                    &ctx,
                    w,
                    &me,
                    MoveArgs { doc_id: a.clone(), parent_id: parent, folder_id: Some(folder) },
                    Some(&scope_for),
                )?)
            })
        };
        move_page(&world, Some(b), None).unwrap();
        let outbox = world.app.store.read(|r| r.sync_outbox_v2(0, 10)).unwrap();
        assert!(outbox.values().flatten().any(|record| record.mutation.operations.iter().any(|op| {
            matches!(&op.change, Change::Set { field: Field::Column(name), .. } if name.starts_with(PLACEMENT_INTENT))
        })));
        let refused = move_page(&peer, None, Some(restricted.to_owned())).unwrap_err();
        assert!(matches!(refused.downcast_ref(), Some(AppError::App { code: "unavailable", .. })));
        let result = move_page(&world, None, Some(restricted.to_owned())).unwrap();
        let id = result["docId"].as_str().unwrap();
        assert_ne!(id, a);
        let outbox = world.app.store.read(|r| r.sync_outbox_v2(0, 10)).unwrap();
        let (sequence, change) = outbox.last_key_value().unwrap();
        let source = change.iter().find(|record| record.mutation.row.id() == a).unwrap();
        let copy = change.iter().find(|record| record.mutation.row.id() == id).unwrap();
        assert!(matches!(source.mutation.operations.as_slice(), [op] if op.change == Change::Delete));
        assert!(source.after.is_none());
        assert!(copy.before.is_none());
        assert_eq!(copy.after.as_ref().unwrap()["folderId"], restricted);
        assert!(!serde_json::to_string(copy.after.as_ref().unwrap()).unwrap().contains(&a));

        let (source, destination): (Vec<_>, Vec<_>) = change.iter().partition(|record| record.after.is_none());
        let mutations = |rows: Vec<&krnl_store::CapturedV2Mutation>| {
            rows.into_iter().map(|record| record.mutation.clone()).collect::<Vec<_>>()
        };
        let source_scope = scope_for(&Place::default()).unwrap();
        let dest_scope = scope_for(&Place { folder_id: Some(restricted.into()), ..Place::default() }).unwrap();
        apply_docs(&peer, dest_scope, *sequence as u64, &mutations(destination));
        apply_docs(&peer, source_scope, *sequence as u64, &mutations(source));
        for replica in [&world, &peer] {
            let (moved, removed, removed_child) = replica
                .app
                .store
                .read(|r| Ok((r.get(Table::Docs, id)?.unwrap(), r.get(Table::Docs, &a)?, r.get(Table::Docs, &child)?)))
                .unwrap();
            assert!(removed.is_none());
            assert!(removed_child.is_none());
            assert_eq!(moved["title"], "Move me");
            assert_eq!(moved.get("tags"), Some(&json!(["field notes"])));
            assert_eq!(moved["docType"], "procedure");
            assert_eq!(moved["reviewDueAt"], 2_000_000_000_000_i64);
            assert_eq!(moved["sourceUrl"], "https://example.com/manual");
            assert_eq!(moved["sourceId"], "wiki:manual");
            assert_eq!(moved["sourceHash"], "v1");
            assert_eq!(moved["icon"], "🧭");
            assert_eq!(moved["font"], "serif");
            assert_eq!(moved["status"], "draft");
            for field in ["reviewedBy", "reviewedAt", "metadataVersion", "sourceRevision", "sourceBaseVersion"] {
                assert!(!moved.contains_key(field), "copied {field}");
            }
            let exported = replica.ok(&replica.owner, "knowledge:exportPage", json!({"docId": id}));
            assert!(exported["markdown"].as_str().unwrap().contains("A live manual"));
            let details = replica.ok(&replica.owner, "knowledge:details", json!({"docId": id}));
            assert_eq!(details["doc"]["tags"], moved["tags"]);
            assert_eq!(details["doc"]["docType"], moved["docType"]);
            assert_eq!(details["doc"]["reviewDueAt"], moved["reviewDueAt"]);
            let descendant = &details["children"][0];
            assert_ne!(descendant["_id"], child);
            assert_eq!(moved["supersededBy"], descendant["_id"]);
            assert_eq!(descendant["status"], "in_review");
            assert_eq!(descendant["tags"], json!(["child"]));
            assert!(descendant.get("supersededBy").is_none());
        }
    }
}
