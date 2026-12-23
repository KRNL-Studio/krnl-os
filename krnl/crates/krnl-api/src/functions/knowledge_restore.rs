//! Literal archive restoration from hub/convex/knowledgeRestore.ts. Authorisation commits before
//! preparation; the final mutation rechecks the caller, destination, mappings and live guards.

use std::collections::{BTreeMap, HashMap, HashSet};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::managed_refs::{parse_url, ManagedUrl, UNAVAILABLE_ATTACHMENT};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::document::{blocks_node, document_blocks, parse_document};
use krnl_docs::knowledge::{review_date, tags, MAX_DOCUMENT_DEPTH, MAX_LINKS};
use krnl_docs::revisions::RevisionKind;
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;

use super::agent_api::agent_for;
use super::agent_api::names::{folder_for, project_for};
use super::args::{args, optional};
use super::docs::{create_doc, CreateDocArgs};
use super::docs_node::prepare_document;
use super::files_access::claims_of;
use super::js::{js_len, js_number, js_trim, truthy};
use super::knowledge::{archive_origin_matches, move_for, safe_integer, update_metadata_for};
use super::prosemirror::{commit_prepared_document, initialize_document};
use super::{fields, now_ms, str_of};
use crate::access::{access, assert_can_at, Feature, Level, Place};
use crate::rpc::{ActionCtx, Ctx};
use crate::storage;

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Copy,
    Update,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Content,
    Links,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileMapping {
    storage_id: String,
    url: String,
}

// TS: hub/convex/knowledgeRestore.ts:14 args
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreArgs {
    #[serde(deserialize_with = "Value::deserialize")]
    document: Value,
    mode: Mode,
    phase: Phase,
    #[serde(default, deserialize_with = "optional")]
    expected_revision: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    base_version: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    project: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    id_map: Option<BTreeMap<String, String>>,
    #[serde(default, deserialize_with = "optional")]
    storage_map: Option<BTreeMap<String, FileMapping>>,
    #[serde(default, deserialize_with = "optional")]
    token_hash: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    agent: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    mcp_token_hash: Option<String>,
}
fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}
fn text<'a>(d: &'a Value, key: &str) -> Option<&'a str> {
    d.get(key).and_then(Value::as_str)
}
fn own<'a, T>(map: &'a Option<BTreeMap<String, T>>, key: &str) -> Option<&'a T> {
    map.as_ref()?.get(key)
}
fn invalid_text(value: Option<&Value>, max: usize, nonempty: bool) -> bool {
    value.is_some_and(|v| v.as_str().is_none_or(|s| js_len(s) > max || (nonempty && s.is_empty())))
}
fn archive_tags(d: &Value) -> AppResult<Option<Vec<String>>> {
    let values: Option<Vec<String>> = d
        .get("tags")
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|_| bad("Invalid archive tags"))?;
    tags(values.as_deref())
}
fn archive_review(d: &Value) -> AppResult<Option<f64>> {
    let value = match d.get("reviewDueAt") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_f64().ok_or_else(|| bad("Invalid review date"))?),
    };
    review_date(value)
}
// TS: hub/convex/knowledgeRestore.ts:66 archive
fn archive(a: &RestoreArgs) -> AppResult<&Value> {
    let d = &a.document;
    if !d.is_object() || js_len(&serde_json::to_string(d)?) > 2_000_000 {
        return Err(bad("Invalid or oversized archive document"));
    }
    for key in ["_id", "workspaceId", "projectId", "folderId", "parentId", "supersededBy"] {
        if invalid_text(d.get(key), 200, true) {
            return Err(bad("Invalid archive document ID"));
        }
    }
    if text(d, "_id").is_none_or(str::is_empty)
        || text(d, "title").is_none_or(|s| js_trim(s).is_empty() || js_len(s) > 200)
    {
        return Err(bad("Use a nonempty archive title of at most 200 characters"));
    }
    if d.get("archived").is_some_and(|v| !v.is_boolean()) {
        return Err(bad("Invalid archive state"));
    }
    if d.get("blocks").is_some_and(|v| !v.is_array()) {
        return Err(bad("Invalid archive blocks"));
    }
    if d.get("blocks").is_none() && text(d, "markdown").is_none() {
        return Err(bad("Archive content is missing"));
    }
    if invalid_text(d.get("icon"), 200, false) {
        return Err(bad("Invalid archive icon"));
    }
    if invalid_text(d.get("sourceUrl"), 4000, false) {
        return Err(bad("Invalid archive source URL"));
    }
    let provenance = d.get("restoreProvenance");
    for value in [
        d.get("sourceId"),
        d.get("sourceHash"),
        provenance.and_then(|p| p.get("sourceId")),
        provenance.and_then(|p| p.get("sourceHash")),
    ] {
        if invalid_text(value, 500, false) {
            return Err(bad("Invalid archive source provenance"));
        }
    }
    if provenance.is_some_and(|p| {
        !p.is_object()
            || text(p, "documentId").is_none_or(|s| s.is_empty() || js_len(s) > 200)
            || invalid_text(p.get("workspaceId"), 200, false)
    }) {
        return Err(bad("Invalid archive restore provenance"));
    }
    if d.get("docType").is_some()
        && !matches!(text(d, "docType"), Some("note" | "brief" | "decision" | "procedure" | "reference"))
    {
        return Err(bad("Invalid archive document type"));
    }
    archive_tags(d)?;
    archive_review(d)?;
    for version in [a.expected_revision, a.base_version].into_iter().flatten() {
        if !safe_integer(version) || version < 0.0 {
            return Err(bad("Invalid restore version"));
        }
    }
    if (a.mode == Mode::Update || a.phase == Phase::Links) && a.expected_revision.is_none() && a.base_version.is_none()
    {
        return Err(bad("Archive replacement requires expectedRevision or baseVersion"));
    }
    if a.mode == Mode::Copy && a.phase == Phase::Content && (a.expected_revision.is_some() || a.base_version.is_some())
    {
        return Err(bad("A new archive copy has no current revision"));
    }
    if a.id_map.as_ref().is_some_and(|m| m.len() > 10_000) || a.storage_map.as_ref().is_some_and(|m| m.len() > 10_000) {
        return Err(bad("Archive mapping is too large"));
    }
    if d.get("links").is_some_and(|v| {
        v.as_array().is_none_or(|links| {
            links.len() > MAX_LINKS
                || links.iter().any(|l| {
                    !l.is_object()
                        || l.get("id").filter(|v| !v.is_null()).or_else(|| l.get("_id")).is_none_or(|v| !v.is_string())
                })
        })
    }) {
        return Err(bad("Invalid archive links"));
    }
    if d.get("attachments").is_some_and(|v| {
        v.as_array().is_none_or(|files| {
            files.len() > MAX_LINKS
                || files.iter().any(|f| {
                    !f.is_object()
                        || text(f, "storageId").is_none_or(str::is_empty)
                        || f.get("url").is_some_and(|v| !v.is_string())
                        || f.get("size").is_some_and(|v| v.as_f64().is_none_or(|n| !safe_integer(n) || n < 0.0))
                        || f.get("contentType").is_some_and(|v| !v.is_string())
                        || f.get("sha256").is_some_and(|v| v.as_str().and_then(attachment_digest).is_none())
                })
        })
    }) {
        return Err(bad("Invalid archive attachments"));
    }
    Ok(d)
}
// TS: hub/convex/knowledgeRestore.ts:139 visibleDoc
fn visible_doc(ctx: &Ctx, r: &Read, me: &Doc, reference: &str, edit: bool) -> AppResult<Doc> {
    visible_restore_doc(ctx, r, me, reference, edit, None)
}

fn visible_restore_doc(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    reference: &str,
    edit: bool,
    archived_from: Option<(&str, Option<&Value>)>,
) -> AppResult<Doc> {
    let doc = if is_id_of(reference, Table::Docs) { r.get(Table::Docs, reference)? } else { None };
    let doc = doc
        .filter(|d| {
            let provenance = d.get("restoreProvenance");
            let copied = archived_from.is_some_and(|(id, workspace)| {
                provenance.and_then(|p| text(p, "documentId")) == Some(id)
                    && provenance.and_then(|p| p.get("workspaceId")) == workspace
            });
            (!truthy(d.get("archived")) || copied) && d.get("workspaceId") == me.get("workspaceId")
        })
        .ok_or_else(|| AppError::app("not_found", "No such restore document"))?;
    let ac = access(ctx, r, me);
    if ac.at(&ac.doc_place(&doc, None)?)?.docs < if edit { Level::Edit } else { Level::View } {
        return Err(AppError::app("not_found", "No such restore document"));
    }
    Ok(doc)
}
struct State {
    me: Doc,
    target: Option<Doc>,
    parent: Option<Doc>,
    project: Option<Doc>,
    folder: Option<Doc>,
}
fn doc_id(doc: Option<&Doc>) -> Option<&str> {
    doc.map(|d| str_of(d, "_id"))
}
// TS: hub/convex/knowledgeRestore.ts:152 state
fn state(ctx: &Ctx, w: &Write, a: &RestoreArgs) -> AppResult<State> {
    let d = archive(a)?;
    if a.mcp_token_hash.is_some()
        || a.token_hash.as_deref().is_none_or(str::is_empty)
        || a.agent.as_deref().is_none_or(str::is_empty)
    {
        return Err(AppError::app("forbidden", "Archive restore requires a local device caller"));
    }
    let (_, me) =
        agent_for(ctx, w, a.token_hash.as_deref().unwrap_or_default(), a.agent.as_deref().unwrap_or_default(), false)?;
    let ac = access(ctx, w, &me);
    let old = text(d, "_id").unwrap_or_default();
    let mapped = own(&a.id_map, old).map(String::as_str);
    let target = if a.phase == Phase::Links || a.mode == Mode::Update {
        let reference = if a.phase == Phase::Links {
            mapped.ok_or_else(|| bad("Map the restored document ID"))?
        } else {
            mapped.unwrap_or(old)
        };
        Some(visible_doc(ctx, w, &me, reference, true)?)
    } else {
        None
    };
    let parent_ref = text(d, "parentId")
        .map(|p| {
            let mapped = own(&a.id_map, p).map(String::as_str);
            if a.phase == Phase::Links {
                mapped.ok_or_else(|| bad("Missing parent document mapping"))
            } else {
                Ok(mapped.unwrap_or(p))
            }
        })
        .transpose()?;
    let parent = parent_ref.filter(|p| !p.is_empty()).map(|p| visible_doc(ctx, w, &me, p, false)).transpose()?;
    let same_workspace = text(d, "workspaceId") == me.get("workspaceId").and_then(Value::as_str);
    let project_ref = a
        .project
        .as_deref()
        .or_else(|| target.as_ref().and_then(|d| d.get("projectId").and_then(Value::as_str)))
        .or_else(|| parent.as_ref().and_then(|d| d.get("projectId").and_then(Value::as_str)))
        .or_else(|| same_workspace.then(|| text(d, "projectId")).flatten());
    let project = project_for(ctx, w, &me, project_ref)?;
    let origin = target.as_ref().map(|d| ac.doc_place(d, None)).transpose()?;
    let inherited = parent.as_ref().map(|d| ac.doc_place(d, None)).transpose()?;
    let folder_ref = a
        .folder
        .as_deref()
        .or_else(|| origin.as_ref().and_then(|p| p.folder_id.as_deref()))
        .or_else(|| inherited.as_ref().and_then(|p| p.folder_id.as_deref()))
        .or_else(|| (a.project.is_none() && same_workspace).then(|| text(d, "folderId")).flatten());
    let folder = folder_for(&ac, project.as_ref(), folder_ref)?;
    let project_id = doc_id(project.as_ref());
    let folder_id = doc_id(folder.as_ref());
    if target.as_ref().is_some_and(|d| {
        d.get("projectId").and_then(Value::as_str) != project_id
            || origin.as_ref().and_then(|p| p.folder_id.as_deref()) != folder_id
    }) {
        return Err(AppError::app("not_found", "The restore target is outside the selected project or folder"));
    }
    if parent.as_ref().is_some_and(|d| {
        d.get("projectId").and_then(Value::as_str) != project_id
            || inherited.as_ref().and_then(|p| p.folder_id.as_deref()) != folder_id
    }) {
        return Err(bad("The restored parent is outside the selected project or folder"));
    }
    assert_can_at(
        ctx,
        w,
        &me,
        &Place {
            project_id: project_id.map(str::to_owned),
            folder_id: folder_id.map(str::to_owned),
            ..Place::default()
        },
        Feature::Docs,
        Level::Edit,
        "restore destination",
    )?;
    if let Some(parent) = &parent {
        let mut node = Some(parent.clone());
        let mut seen: HashSet<String> = doc_id(target.as_ref()).map(str::to_owned).into_iter().collect();
        let mut depth = 0;
        while let Some(n) = node {
            let id = str_of(&n, "_id");
            depth += 1;
            if seen.contains(id)
                || depth >= MAX_DOCUMENT_DEPTH
                || n.get("workspaceId") != me.get("workspaceId")
                || n.get("projectId").and_then(Value::as_str) != project_id
            {
                return Err(bad("Invalid restored document hierarchy"));
            }
            seen.insert(id.to_owned());
            node = n
                .get("parentId")
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty())
                .map(|p| w.get(Table::Docs, p)?.ok_or_else(|| bad("Invalid restored document hierarchy")))
                .transpose()?;
        }
    }
    Ok(State { me, target, parent, project, folder })
}
// TS: hub/convex/knowledgeRestore.ts:214 authorize (internalMutation)
fn authorize(ctx: &Ctx, w: &Write, value: Value) -> AppResult<Value> {
    let s = state(ctx, w, &args(value)?)?;
    Ok(s.target.as_ref().map_or(Value::Null, |doc| js_number(metadata_version(doc))))
}

fn metadata_version(doc: &Doc) -> f64 {
    doc.get("metadataVersion").and_then(Value::as_f64).unwrap_or(0.0)
}
// TS: hub/convex/knowledgeRestore.ts:223 attachmentDigest.
fn attachment_digest(value: &str) -> Option<[u8; 32]> {
    let bytes = if value.len() == 64 { hex::decode(value).ok()? } else { STANDARD.decode(value).ok()? };
    bytes.try_into().ok()
}

/// Native's storage transaction owns the bytes alongside their metadata and claims.
fn verify_attachment(w: &Write, meta: &Doc, digest: [u8; 32]) -> AppResult<()> {
    let bad_checksum = || bad("Mapped attachment bytes do not match their checksum");
    let size = meta.get("size").and_then(Value::as_u64).ok_or_else(bad_checksum)?;
    let path = meta.get("path").and_then(Value::as_str).unwrap_or_default();
    let key = meta.get("key").and_then(Value::as_str).unwrap_or(path);
    let mut query = w
        .conn()
        .prepare_cached("select n, bytes from fileChunks where id = ?1 order by n")
        .map_err(anyhow::Error::from)?;
    let mut chunks = query.query([key]).map_err(anyhow::Error::from)?;
    let mut expected_number = 0;
    let mut remaining = size;
    let mut hash = Sha256::new();
    while let Some(chunk) = chunks.next().map_err(anyhow::Error::from)? {
        let number: u64 = chunk.get(0).map_err(anyhow::Error::from)?;
        let bytes: Vec<u8> = chunk.get(1).map_err(anyhow::Error::from)?;
        let length = remaining.min(storage::ATTACHMENT_CHUNK_BYTES as u64);
        if number != expected_number || (length == 0 && number != 0) || bytes.len() as u64 != length {
            return Err(bad_checksum());
        }
        hash.update(bytes);
        remaining -= length;
        expected_number += 1;
    }
    if expected_number == 0 {
        // Offloaded to the object store: the offloader hashed the bytes it moved.
        return match storage::remote_digest(w, key)? {
            Some((stored, sha256)) if stored == size && hex::decode(&sha256).ok().as_deref() == Some(&digest[..]) => {
                Ok(())
            }
            _ => Err(bad_checksum()),
        };
    }
    let actual: [u8; 32] = hash.finalize().into();
    if remaining != 0 || actual != digest {
        return Err(bad_checksum());
    }
    Ok(())
}

// TS: hub/convex/knowledgeRestore.ts:224 restoreDestination.
fn restore_destination(value: &str, origin: &Url) -> bool {
    value.starts_with("atlas://doc/")
        || value.starts_with("atlas://file/")
        || origin.join(value).is_ok_and(|parsed| archive_origin_matches(value, &parsed, origin))
}

// TS: hub/convex/knowledgeRestore.ts:256 managedUrl.
fn managed_url(value: &str) -> AppResult<Option<ManagedUrl<'_>>> {
    parse_url(value).map_err(|e| bad(e.to_string()))
}

struct Remap<'a, 'b> {
    ctx: &'a Ctx<'b>,
    w: &'a Write<'a>,
    a: &'a RestoreArgs,
    state: &'a State,
    docs: HashMap<String, Doc>,
    files: HashMap<String, String>,
    attachment_urls: HashMap<String, String>,
    origin: Url,
}
impl Remap<'_, '_> {
    fn mapped_doc(&mut self, old: &str) -> AppResult<Doc> {
        if let Some(doc) = self.docs.get(old) {
            return Ok(doc.clone());
        }
        let reference = own(&self.a.id_map, old).ok_or_else(|| bad(format!("Missing document mapping for {old}")))?;
        let doc = visible_restore_doc(
            self.ctx,
            self.w,
            &self.state.me,
            reference,
            false,
            Some((old, self.a.document.get("workspaceId"))),
        )?;
        self.docs.insert(old.into(), doc.clone());
        Ok(doc)
    }
    fn mapped_file(&mut self, old: &str) -> AppResult<String> {
        if let Some(reference) = self.files.get(old) {
            return Ok(reference.clone());
        }
        let mapping =
            own(&self.a.storage_map, old).ok_or_else(|| bad(format!("Missing attachment mapping for {old}")))?;
        let meta = if is_id_of(&mapping.storage_id, Table::Storage) {
            let claims = claims_of(self.w, &mapping.storage_id)?;
            let claimed = claims.count == 1
                && claims.doc_media.first().is_some_and(|claim| {
                    claim.get("removedAt").is_none()
                        && claim.get("docId").and_then(Value::as_str) == doc_id(self.state.target.as_ref())
                        && claim.get("workspaceId") == self.state.me.get("workspaceId")
                });
            if claimed {
                self.w.get(Table::Storage, &mapping.storage_id)?
            } else {
                None
            }
        } else {
            None
        };
        let Some(meta) = meta.filter(|meta| meta.get("workspaceId") == self.state.me.get("workspaceId")) else {
            return Err(AppError::app("forbidden", "Mapped attachment does not belong to the restored document"));
        };
        let digest = meta
            .get("sha256")
            .and_then(Value::as_str)
            .and_then(attachment_digest)
            .ok_or_else(|| bad("Mapped attachment checksum is unavailable"))?;
        let archived = self
            .a
            .document
            .get("attachments")
            .and_then(Value::as_array)
            .and_then(|files| files.iter().find(|f| text(f, "storageId") == Some(old)));
        if archived.is_some_and(|f| {
            f.get("size").is_some_and(|n| n.as_f64() != meta.get("size").and_then(Value::as_f64))
                || text(f, "contentType").is_some_and(|t| {
                    t != meta.get("contentType").and_then(Value::as_str).unwrap_or("application/octet-stream")
                })
                || text(f, "sha256").is_some_and(|hash| attachment_digest(hash) != Some(digest))
        }) {
            return Err(bad("Mapped attachment metadata differs from the archive"));
        }
        let url = Url::parse(&mapping.url).map_err(|_| bad("Invalid mapped attachment URL"))?;
        let current =
            storage::get_url(self.ctx.app, self.w, &mapping.storage_id, Some(&storage::context_of(self.ctx)))?;
        let path = format!(
            "/api/storage/{}",
            storage::encode_component(meta.get("path").and_then(Value::as_str).unwrap_or(""), false)
        );
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some_and(|p| !p.is_empty())
            || url.path() != path
            || url.query_pairs().find(|(k, _)| k == "storageId").is_none_or(|(_, v)| v != mapping.storage_id)
            || current
                .as_ref()
                .is_none_or(|current| Url::parse(current).map_or(true, |current| current.origin() != url.origin()))
        {
            return Err(bad("Mapped attachment URL does not address the uploaded file"));
        }
        verify_attachment(self.w, &meta, digest)?;
        let reference = format!("atlas://file/{}", mapping.storage_id);
        self.files.insert(old.into(), reference.clone());
        Ok(reference)
    }
}

trait BlockReferences {
    fn url(&mut self, value: &str) -> AppResult<String>;
    fn storage_id(&mut self, old: &str) -> AppResult<Option<String>>;
}

impl BlockReferences for Remap<'_, '_> {
    fn url(&mut self, value: &str) -> AppResult<String> {
        if !restore_destination(value, &self.origin) {
            return Ok(value.into());
        }
        if let Some(old) = self.attachment_urls.get(value).cloned() {
            return self.mapped_file(&old);
        }
        match managed_url(value)? {
            Some(ManagedUrl::Document { id, suffix, atlas }) => {
                let doc = self.mapped_doc(&id)?;
                Ok(if atlas {
                    format!("atlas://doc/{}{suffix}", str_of(&doc, "_id"))
                } else {
                    let project = doc
                        .get("projectId")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                        .map(|p| format!("p/{p}/"))
                        .unwrap_or_default();
                    format!(
                        "/w/{}/{project}docs/{}{suffix}",
                        str_of(&self.state.me, "workspaceId"),
                        str_of(&doc, "_id")
                    )
                })
            }
            Some(ManagedUrl::Attachment { id }) => self.mapped_file(&id),
            None => Ok(value.into()),
        }
    }

    fn storage_id(&mut self, old: &str) -> AppResult<Option<String>> {
        self.mapped_file(old)?;
        Ok(own(&self.a.storage_map, old).map(|mapping| mapping.storage_id.clone()))
    }
}

struct Placeholders<'a> {
    attachment_urls: HashSet<&'a str>,
    origin: Url,
}

// TS: hub/convex/knowledgeRestore.ts:500 contentPlaceholder.
impl BlockReferences for Placeholders<'_> {
    fn url(&mut self, value: &str) -> AppResult<String> {
        if !restore_destination(value, &self.origin) {
            return Ok(value.into());
        }
        if self.attachment_urls.contains(value) {
            return Ok(UNAVAILABLE_ATTACHMENT.into());
        }
        Ok(match managed_url(value)? {
            Some(ManagedUrl::Document { .. }) => "#document-unavailable",
            Some(ManagedUrl::Attachment { .. }) => UNAVAILABLE_ATTACHMENT,
            None => value,
        }
        .into())
    }

    fn storage_id(&mut self, _old: &str) -> AppResult<Option<String>> {
        Ok(None)
    }
}

// TS: hub/convex/knowledgeRestore.ts:494 mapBlocks.
fn map_inline(references: &mut impl BlockReferences, value: &mut Value) -> AppResult<()> {
    if let Some(items) = value.as_array_mut() {
        for item in items {
            map_inline(references, item)?;
        }
        return Ok(());
    }
    let Some(node) = value.as_object_mut() else { return Ok(()) };
    if node.get("type").and_then(Value::as_str) == Some("link") {
        if let Some(href) = node.get("href").and_then(Value::as_str) {
            let mapped = references.url(href)?;
            node.insert("href".into(), json!(mapped));
        }
    }
    for key in ["content", "rows", "cells"] {
        if let Some(value) = node.get_mut(key) {
            map_inline(references, value)?;
        }
    }
    Ok(())
}
fn map_block(references: &mut impl BlockReferences, value: &mut Value) -> AppResult<()> {
    let Some(node) = value.as_object_mut() else { return Ok(()) };
    if let Some(content) = node.get_mut("content") {
        map_inline(references, content)?;
    }
    if let Some(children) = node.get_mut("children").and_then(Value::as_array_mut) {
        for child in children {
            map_block(references, child)?;
        }
    }
    if matches!(node.get("type").and_then(Value::as_str), Some("image" | "file" | "audio" | "video")) {
        if let Some(props) = node.get_mut("props").and_then(Value::as_object_mut) {
            if let Some(url) = props.get("url").and_then(Value::as_str) {
                let mapped = references.url(url)?;
                props.insert("url".into(), json!(mapped));
            }
            if let Some(old) = props.get("storageId").and_then(Value::as_str) {
                if let Some(mapped) = references.storage_id(old)? {
                    props.insert("storageId".into(), json!(mapped));
                } else {
                    props.remove("storageId");
                    props.insert("url".into(), json!(UNAVAILABLE_ATTACHMENT));
                }
            }
        }
    }
    Ok(())
}
// TS: hub/convex/knowledgeRestore.ts:304 remap
fn remap(
    ctx: &Ctx,
    w: &Write,
    a: &RestoreArgs,
    state: &State,
    mut blocks: Vec<Value>,
) -> AppResult<(Vec<Value>, Option<String>, Option<String>)> {
    let mut mapper = Remap {
        ctx,
        w,
        a,
        state,
        docs: HashMap::new(),
        files: HashMap::new(),
        attachment_urls: HashMap::new(),
        origin: storage::file_origin(ctx.app),
    };
    if let Some(files) = a.document.get("attachments").and_then(Value::as_array) {
        for file in files {
            if let Some(url) = text(file, "url").filter(|s| !s.is_empty()) {
                mapper.attachment_urls.insert(url.into(), text(file, "storageId").unwrap_or_default().into());
            }
        }
    }
    if let Some(links) = a.document.get("links").and_then(Value::as_array) {
        for link in links {
            mapper.mapped_doc(text(link, "id").or_else(|| text(link, "_id")).unwrap_or_default())?;
        }
    }
    if let Some(files) = a.document.get("attachments").and_then(Value::as_array) {
        for file in files {
            mapper.mapped_file(text(file, "storageId").unwrap_or_default())?;
        }
    }
    let successor = text(&a.document, "supersededBy")
        .map(|old| mapper.mapped_doc(old).map(|d| str_of(&d, "_id").to_owned()))
        .transpose()?;
    let source_url = text(&a.document, "sourceUrl").map(|url| mapper.url(url)).transpose()?;
    for block in &mut blocks {
        map_block(&mut mapper, block)?;
    }
    Ok((blocks, successor, source_url))
}
// TS: hub/convex/knowledgeRestore.ts:380 commit (internalMutation)
fn commit(ctx: &Ctx, w: &Write, mut value: Value) -> AppResult<Value> {
    let expected_metadata_version =
        value.as_object_mut().and_then(|m| m.remove("expectedMetadataVersion")).and_then(|n| n.as_f64());
    let content = value
        .as_object_mut()
        .and_then(|m| m.remove("content"))
        .and_then(|v| v.as_str().map(str::to_owned))
        .ok_or_else(|| AppError::BadArgs("content must be a string".into()))?;
    let a: RestoreArgs = args(value)?;
    let s = state(ctx, w, &a)?;
    let metadata_version = s.target.as_ref().map(metadata_version);
    if expected_metadata_version.is_some() && expected_metadata_version != metadata_version {
        return Err(AppError::app(
            "conflict",
            "These details changed since you opened them; review the current details before saving",
        ));
    }
    let d = &a.document;
    if a.phase == Phase::Links {
        let (blocks, successor, source_url) = remap(ctx, w, &a, &s, document_blocks(&parse_document(&content)?)?)?;
        let id = doc_id(s.target.as_ref()).ok_or_else(|| AppError::app("not_found", "No such restore document"))?;
        let mut write = json!({ "docId": id, "content": blocks_node(&json!(blocks))?.to_json_string(), "reason": "Archive link restore", "kind": "restore" });
        guards(&mut write, &a);
        let written = commit_prepared_document(ctx, w, &s.me, write)?;
        let mut movement = json!({ "docId": id, "parentId": doc_id(s.parent.as_ref()) });
        if s.parent.is_none() {
            if let Some(folder) = doc_id(s.folder.as_ref()) {
                movement["folderId"] = json!(folder);
            }
        }
        move_for(ctx, w, &s.me, args(movement)?)?;
        update_metadata_for(
            ctx,
            w,
            &s.me,
            args(json!({ "docId": id, "status": "draft", "supersededBy": successor }))?,
        )?;
        let mut patch = fields(
            json!({ "sourceUrl": source_url, "sourceHash": null, "sourceRevision": null, "sourceBaseVersion": null }),
        );
        if a.mode == Mode::Copy {
            patch.insert("archived".into(), d.get("archived").cloned().unwrap_or(json!(false)));
        }
        w.patch(Table::Docs, id, patch)?;
        return Ok(json!({ "documentId": id, "revision": written.revision, "baseVersion": written.base_version }));
    }
    let mut placeholders = Placeholders {
        attachment_urls: d
            .get("attachments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|file| text(file, "url"))
            .collect(),
        origin: storage::file_origin(ctx.app),
    };
    let source = document_blocks(&parse_document(&content)?)?;
    let mut blocks = source.clone();
    for block in &mut blocks {
        map_block(&mut placeholders, block)?;
    }
    let content = if blocks == source { content } else { blocks_node(&json!(blocks))?.to_json_string() };
    let source_url = text(d, "sourceUrl").map(|url| placeholders.url(url)).transpose()?;
    let id = match doc_id(s.target.as_ref()) {
        Some(id) => id.to_owned(),
        None => create_doc(
            ctx,
            w,
            &s.me,
            CreateDocArgs {
                title: text(d, "title").map(str::to_owned),
                icon: text(d, "icon").map(str::to_owned),
                project_id: doc_id(s.project.as_ref()).map(str::to_owned),
                folder_id: doc_id(s.folder.as_ref()).map(str::to_owned),
                parent_id: doc_id(s.parent.as_ref()).map(str::to_owned),
                markdown: None,
            },
            false,
        )?,
    };
    let written = if s.target.is_some() {
        let mut write =
            json!({ "docId": id, "content": content, "reason": "Archive content restore", "kind": "restore" });
        guards(&mut write, &a);
        commit_prepared_document(ctx, w, &s.me, write)?
    } else {
        initialize_document(
            ctx,
            w,
            &id,
            str_of(&s.me, "_id"),
            &content,
            "Archive content restore",
            RevisionKind::Restore,
        )?
    };
    let mut provenance = fields(json!({ "documentId": text(d, "_id"), "restoredAt": js_number(now_ms()) }));
    for key in ["workspaceId", "sourceId", "sourceHash"] {
        let value = d
            .get(key)
            .or_else(|| (key != "workspaceId").then(|| d.get("restoreProvenance").and_then(|p| p.get(key))).flatten());
        if let Some(value) = value {
            provenance.insert(key.into(), value.clone());
        }
    }
    w.patch(Table::Docs, &id, fields(json!({
        "title": js_trim(text(d, "title").unwrap_or_default()), "icon": d.get("icon"), "docType": text(d, "docType").unwrap_or("note"),
        "tags": archive_tags(d)?, "reviewDueAt": archive_review(d)?.map(js_number), "sourceUrl": source_url, "restoreProvenance": provenance,
        "status": "draft", "reviewedAt": null, "reviewedBy": null, "supersededBy": null,
        "sourceHash": null, "sourceRevision": null, "sourceBaseVersion": null, "updatedAt": js_number(now_ms()), "updatedBy": str_of(&s.me, "_id"),
        "metadataVersion": metadata_version.map(|version| js_number(version + 1.0)),
    })))?;
    Ok(json!({ "documentId": id, "revision": written.revision, "baseVersion": written.base_version }))
}
fn guards(value: &mut Value, a: &RestoreArgs) {
    if let Some(revision) = a.expected_revision {
        value["expectedRevision"] = json!(revision);
    }
    if let Some(version) = a.base_version {
        value["baseVersion"] = json!(version);
    }
}
/// An archive page can hold a table the core will not lay out as a page, as the editor never checks a
/// table's size. The refusal names the page and says what to do (DECISIONS.md, 16 Dec 2026). The kit
/// checks a whole archive for such tables before it restores any page.
fn not_restorable(d: &Value, input: &Value, error: AppError) -> AppError {
    if !super::docs_node::holds_oversized_table(input) {
        return error;
    }
    // `archive` has checked that the page has a title.
    let title = text(d, "title").unwrap_or_default();
    bad(format!(
        "\"{title}\" has {}, so it was not restored. Split the table into smaller ones where the archive came from, export again and restore the new archive",
        super::docs_node::OVERSIZED_TABLE
    ))
}
#[cfg(test)]
type CommitHook = Box<dyn FnOnce(&ActionCtx)>;
#[cfg(test)]
thread_local! { static BEFORE_COMMIT: std::cell::RefCell<Option<CommitHook>> = const { std::cell::RefCell::new(None) }; }
// TS: hub/convex/knowledgeRestore.ts:470 call (internalAction)
pub(crate) fn call(ctx: &ActionCtx, value: Value) -> AppResult<Value> {
    let a: RestoreArgs = args(value.clone())?;
    let d = archive(&a)?;
    let expected_metadata_version =
        ctx.write(|w| authorize(&Ctx::new(ctx.app, &super::prosemirror::nobody()), w, value.clone()))?;
    let input = if let Some(blocks) = d.get("blocks") {
        json!({ "blocks": blocks })
    } else {
        json!({ "markdown": d.get("markdown") })
    };
    // Before anything of this page is written: a refusal here leaves it as it was.
    let prepared = prepare_document(input.clone()).map_err(|error| not_restorable(d, &input, error))?;
    let content = prepared
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("prepared content is missing")))?;
    #[cfg(test)]
    BEFORE_COMMIT.with(|hook| {
        if let Some(hook) = hook.borrow_mut().take() {
            hook(ctx);
        }
    });
    let mut value = value;
    value["content"] = json!(content);
    if !expected_metadata_version.is_null() {
        value["expectedMetadataVersion"] = expected_metadata_version;
    }
    ctx.write(|w| commit(&Ctx::new(ctx.app, &super::prosemirror::nobody()), w, value))
}
#[cfg(test)]
mod tests;
