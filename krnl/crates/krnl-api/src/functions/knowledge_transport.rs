//! hub/convex/knowledgeTransport.ts: rich document operations for a device's agents, which the
//! agent dispatcher sends here (its `RICH` actions). Device keys can read live pages with their
//! guards, write or restore revisions, import sources, export live pages and restore archives. A
//! person's remote MCP connection (`mcp_token_hash`, server/handler.ts:345-347) does the same within
//! its grant's scope, except restoring archives.

use std::sync::OnceLock;

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::{blocks_node, document_markdown};
use krnl_docs::revisions::{revision_content, RevisionKind};
use krnl_store::{Doc, Index, Read, Write};
use regex::Regex;
use serde_json::{json, Map, Value};

use super::agent_api::args::Args;
use super::agent_api::names::{folder_for, project_for};
use super::agent_api::{agent_for, caller_for};
use super::docs::{create_doc, CreateDocArgs};
use super::docs_node::{prepare_document, read_document, write_document, MAX_DOCUMENT_LENGTH};
use super::js::{js_len, js_trim, truthy};
use super::knowledge::agent::doc_for;
use super::knowledge::{
    archive_origin_matches, export_page_for, import_document_for, page_for, safe_integer, ImportArgs, KnowledgeCaller,
    PageArgs,
};
use super::mcp_oauth::{agent_grant_live, principal_for};
use super::prosemirror::{initialize_document, unique_row};
use super::str_of;
use crate::access::{access, assert_can_at, Feature, Level, REVOKED_CONNECTION};
use crate::rpc::{ActionCtx, Ctx};
use crate::storage::StorageCredential;

/// TS: knowledgeTransport.ts:25
pub(crate) const RICH_ACTIONS: [&str; 6] =
    ["doc_read", "doc_write", "doc_restore", "knowledge_import", "knowledge_export", "knowledge_restore"];

/// TS: knowledgeTransport.ts:33 writes
const WRITES: [&str; 4] = ["doc_write", "doc_restore", "knowledge_import", "knowledge_restore"];

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// One call (TS `RequestArgs`): a device key's, as the dispatcher sends it, or a person's remote MCP
/// connection's, `{ mcpTokenHash, action, args }` (server/handler.ts:346). TS leaves `tokenHash` and
/// `agent` undefined for a person; here they are empty.
pub(crate) struct Request<'a> {
    pub token_hash: &'a str,
    pub agent: &'a str,
    pub action: &'a str,
    pub args: &'a Value,
    pub grant_token_hash: Option<&'a str>,
    pub mcp_token_hash: Option<&'a str>,
}

/// TS: knowledgeTransport.ts:34 object
fn object(value: &Value) -> AppResult<Args> {
    match value {
        Value::Null => Ok(Map::new()),
        Value::Object(m) => Ok(m.clone()),
        _ => Err(bad("args must be an object")),
    }
}

/// TS: knowledgeTransport.ts:39 text: absent is none; anything but text within `max` is refused.
fn text<'a>(a: &'a Args, key: &str, max: usize) -> AppResult<Option<&'a str>> {
    match a.get(key) {
        None => Ok(None),
        Some(Value::String(s)) if js_len(s) <= max => Ok(Some(s)),
        Some(_) => Err(bad(format!("Invalid {key}"))),
    }
}

// TS: hub/convex/knowledgeTransport.ts:45 version
fn version(a: &Args, key: &str) -> AppResult<Option<f64>> {
    match a.get(key) {
        None => Ok(None),
        Some(v) => {
            v.as_f64().filter(|n| safe_integer(*n) && *n >= 0.0).map(Some).ok_or_else(|| bad(format!("Invalid {key}")))
        }
    }
}

// TS: hub/convex/knowledgeTransport.ts:56-60 exportLimit. Null, like absence, defaults to one.
fn export_limit(a: &Args) -> AppResult<f64> {
    let value = match a.get("limit") {
        None | Some(Value::Null) => 1.0,
        Some(value) => value
            .as_f64()
            .filter(|n| n.fract() == 0.0 && *n >= 1.0)
            .ok_or_else(|| bad("limit must be a whole number, 1 or more"))?,
    };
    Ok(value.min(10.0))
}

// TS: hub/convex/knowledgeTransport.ts:61 explicitCreation
fn explicit_creation(a: &Args) -> AppResult<bool> {
    if a.get("create").is_some_and(|v| !v.is_boolean()) {
        return Err(bad("create must be a boolean"));
    }
    if a.get("create") != Some(&Value::Bool(true)) {
        return Ok(false);
    }
    if ["id", "expectedRevision", "baseVersion"].iter().any(|key| a.contains_key(*key)) {
        return Err(bad("Explicit creation requires a title without id, expectedRevision or baseVersion"));
    }
    if text(a, "title", 200)?.is_none_or(|s| js_trim(s).is_empty()) {
        return Err(bad("A title is required for a new document"));
    }
    Ok(true)
}

// TS: hub/convex/knowledgeTransport.ts:70 withoutTitleHeading. The class is JavaScript's \s.
fn without_title_heading(markdown: &str, title: Option<&str>) -> String {
    let Some(title) = title.filter(|t| !js_trim(t).is_empty()) else { return markdown.to_owned() };
    static HEADING: OnceLock<Regex> = OnceLock::new();
    static BLANK: OnceLock<Regex> = OnceLock::new();
    let heading = HEADING.get_or_init(|| Regex::new(r"^[\x09-\x0D\x20\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]*#[ \t]+([^\r\n\x{2028}\x{2029}]+?)[ \t#]*(?:\r?\n|$)").unwrap());
    let Some(found) = heading.captures(markdown) else { return markdown.to_owned() };
    if js_trim(found.get(1).unwrap().as_str()).to_lowercase() != js_trim(title).to_lowercase() {
        return markdown.to_owned();
    }
    let rest = &markdown[found.get(0).unwrap().end()..];
    let blank = BLANK.get_or_init(|| {
        Regex::new(
            r"^[\x09-\x0D\x20\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]*\n",
        )
        .unwrap()
    });
    blank.replace(rest, "").into_owned()
}

// TS: hub/convex/knowledgeTransport.ts:77 input
fn input(a: &Args) -> AppResult<Value> {
    let markdown = match a.get("markdown") {
        None => None,
        Some(Value::String(s)) if js_len(s) <= MAX_DOCUMENT_LENGTH => Some(s),
        Some(_) => return Err(bad("Invalid markdown")),
    };
    if a.get("blocks").is_some_and(|v| !v.is_array()) {
        return Err(bad("blocks must be an array"));
    }
    if markdown.is_some() == a.contains_key("blocks") {
        return Err(bad("Provide exactly one of markdown or blocks"));
    }
    Ok(match markdown {
        Some(s) => json!({ "markdown": s }),
        None => json!({ "blocks": a["blocks"] }),
    })
}

/// TS: hub/convex/knowledgeTransport.ts:86 archiveBlocks. Only recognised destinations change.
fn archive_blocks(blocks: &Value, attachments: &[Value]) -> AppResult<Value> {
    let files = attachments
        .iter()
        .map(|file| {
            Ok((
                file["storageId"].as_str().unwrap_or_default().to_owned(),
                url::Url::parse(file["url"].as_str().unwrap_or_default()).map_err(|e| AppError::Internal(e.into()))?,
            ))
        })
        .collect::<AppResult<std::collections::HashMap<_, _>>>()?;
    let base = url::Url::parse("https://archive.invalid").expect("a constant URL");
    let destination = |value: &str| -> String {
        let Ok(parsed) = base.join(value) else { return value.to_owned() };
        let Some((_, storage_id)) = parsed.query_pairs().find(|(key, _)| key == "storageId") else {
            return value.to_owned();
        };
        let Some(file) = files.get(storage_id.as_ref()) else { return value.to_owned() };
        if parsed.path() != file.path() || !archive_origin_matches(value, &parsed, file) {
            return value.to_owned();
        }
        format!("atlas://file/{storage_id}")
    };
    fn inline(value: &Value, url: &impl Fn(&str) -> String) -> Value {
        match value {
            Value::Array(values) => Value::Array(values.iter().map(|v| inline(v, url)).collect()),
            Value::Object(node) => {
                let mut copy = node.clone();
                if node.get("type").and_then(Value::as_str) == Some("link") {
                    if let Some(href) = node.get("href").and_then(Value::as_str) {
                        copy.insert("href".into(), json!(url(href)));
                    }
                }
                for key in ["content", "rows", "cells"] {
                    if let Some(value) = node.get(key) {
                        copy.insert(key.into(), inline(value, url));
                    }
                }
                Value::Object(copy)
            }
            _ => value.clone(),
        }
    }
    fn block(value: &Value, url: &impl Fn(&str) -> String) -> Value {
        let Some(node) = value.as_object() else { return value.clone() };
        let mut copy = node.clone();
        if let Some(content) = node.get("content") {
            copy.insert("content".into(), inline(content, url));
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            copy.insert("children".into(), Value::Array(children.iter().map(|v| block(v, url)).collect()));
        }
        if matches!(node.get("type").and_then(Value::as_str), Some("image" | "file" | "audio" | "video")) {
            if let Some(props) = node.get("props").and_then(Value::as_object) {
                let mut props = props.clone();
                if let Some(value) = props.get("url").and_then(Value::as_str) {
                    props.insert("url".into(), json!(url(value)));
                }
                copy.insert("props".into(), Value::Object(props));
            }
        }
        Value::Object(copy)
    }
    Ok(Value::Array(blocks.as_array().into_iter().flatten().map(|v| block(v, &destination)).collect()))
}

/// The caller, read-only: None when the name has never called before. TS: knowledgeTransport.ts:128
/// member
fn member(ctx: &Ctx, r: &Read, req: &Request, record: Option<&Write>) -> AppResult<Option<Doc>> {
    if !RICH_ACTIONS.contains(&req.action) {
        return Err(bad("Unknown document operation"));
    }
    // TS: knowledgeTransport.ts:130-142, a person's remote MCP connection, checked in every transaction.
    if let Some(mcp_token_hash) = req.mcp_token_hash {
        if mcp_token_hash.is_empty()
            || !req.token_hash.is_empty()
            || !req.agent.is_empty()
            || req.action == "knowledge_restore"
        {
            return Err(AppError::app("forbidden", "This operation is unavailable to cloud clients"));
        }
        return match principal_for(ctx.app, r, mcp_token_hash)? {
            Some(p) if !(WRITES.contains(&req.action) && p.scope != "write") => Ok(Some(p.member)),
            _ => Err(AppError::app("forbidden", "The connection does not allow this operation")),
        };
    }
    if req.token_hash.is_empty() {
        return Err(AppError::app("unauthorized", "A device key is required"));
    }
    if let Some(grant) = req.grant_token_hash {
        if !agent_grant_live(ctx.app, r, grant, req.token_hash)? {
            return Err(AppError::app("forbidden", REVOKED_CONNECTION));
        }
    }
    match record {
        Some(w) => Ok(Some(agent_for(ctx, w, req.token_hash, req.agent, false)?.1)),
        None => Ok(caller_for(ctx, r, req.token_hash, req.agent, false)?.me),
    }
}

/// TS: knowledgeTransport.ts:153 workspace: a workspace the call names must be the caller's.
fn workspace(a: &Args, me: &Doc) -> AppResult<()> {
    match text(a, "workspaceId", 200)? {
        Some(w) if w != str_of(me, "workspaceId") => Err(AppError::app("not_found", "No such workspace")),
        _ => Ok(()),
    }
}

struct Context {
    me: Doc,
    doc: Option<Doc>,
    historic: Option<Doc>,
    project_id: Option<String>,
    folder_id: Option<String>,
    page: Option<Value>,
}

/// TS: knowledgeTransport.ts:169 context, device document and transfer branches.
fn context(ctx: &Ctx, r: &Read, req: &Request) -> AppResult<Option<Context>> {
    let Some(me) = member(ctx, r, req, None)? else { return Ok(None) };
    let a = object(req.args)?;
    workspace(&a, &me)?;
    let new_page = req.action == "doc_write" && explicit_creation(&a)?;
    // These resolvers perform no mutations unless project creation is requested.
    let project = project_for(ctx, r, &me, text(&a, "project", 500)?)?;
    let folder = folder_for(&access(ctx, r, &me), project.as_ref(), text(&a, "folder", 500)?)?;
    let project_id = project.as_ref().map(|p| str_of(p, "_id").to_owned());
    let folder_id = folder.as_ref().map(|f| str_of(f, "_id").to_owned());
    if new_page || matches!(req.action, "knowledge_import" | "knowledge_export") {
        let page = if req.action == "knowledge_export" {
            Some(export_context(ctx, r, &me, &a, project_id.as_deref(), folder_id.as_deref())?)
        } else {
            None
        };
        return Ok(Some(Context { me, doc: None, historic: None, project_id, folder_id, page }));
    }
    let reference = match text(&a, "id", 500)? {
        Some(id) => Some(id),
        None => text(&a, "title", 200)?,
    };
    let reference = reference.filter(|r| !r.is_empty()).ok_or_else(|| bad("Give a document id or title"))?;
    let mut named = a.clone();
    named.insert("id".into(), json!(reference));
    let doc = match doc_for(ctx, r, &me, &named, req.action == "doc_write") {
        Ok(doc) => Some(doc.into_inner()),
        Err(AppError::App { code: "not_found", .. }) if req.action == "doc_write" && !a.contains_key("id") => None,
        Err(e) => return Err(e),
    };
    if let Some(doc) = &doc {
        if req.action != "doc_read" {
            assert_can_at(
                ctx,
                r,
                &me,
                &access(ctx, r, &me).doc_place(doc, None)?,
                Feature::Docs,
                Level::Edit,
                "document",
            )?;
        }
    }
    let historic = if req.action == "doc_restore" {
        let revision = version(&a, "revision")?.ok_or_else(|| bad("revision is required"))?;
        let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?
            .eq("docId", str_of(doc.as_ref().unwrap(), "_id"))
            .eq("revision", json!(revision));
        Some(unique_row(r, &range)?.ok_or_else(|| AppError::app("not_found", "No such document revision"))?)
    } else {
        None
    };
    Ok(Some(Context { me, doc, historic, project_id, folder_id, page: None }))
}

/// TS: knowledgeTransport.ts:282 call
pub(crate) fn call(ctx: &ActionCtx, req: &Request) -> AppResult<Value> {
    let a = object(req.args)?;
    if req.action == "knowledge_restore" {
        return restore_call(ctx, req, a);
    }
    let mut c = ctx.query(|c, r| context(c, r, req))?;
    if c.is_none() {
        // TS: knowledgeTransport.ts:160 initializeCaller
        ctx.mutation(|c, w| {
            if member(c, w, req, None)?.is_none() {
                agent_for(c, w, req.token_hash, req.agent, false)?;
            }
            Ok(())
        })?;
        c = ctx.query(|c, r| context(c, r, req))?;
    }
    let Some(c) = c else { return Err(AppError::app("unauthorized", "The device caller is unavailable")) };
    if req.action == "knowledge_import" {
        return import_call(ctx, req, &a, &c);
    }
    if req.action == "knowledge_export" {
        return export_call(ctx, req, &c);
    }
    if req.action != "doc_read" {
        return write_call(ctx, req, &a, &c);
    }
    let me = c.me;
    let doc = c.doc.unwrap();
    let format = text(&a, "format", 20)?.unwrap_or("markdown");
    if format != "markdown" && format != "blocks" {
        return Err(bad("format must be markdown or blocks"));
    }
    let mut read = json!({ "docId": doc["_id"] });
    read.as_object_mut().unwrap().extend(auth(req, &me));
    let live = read_document(ctx, read)?;
    let mut out = json!({
        "id": live["doc"]["_id"],
        "title": live["doc"]["title"],
        "revision": live["revision"],
        "baseVersion": live["baseVersion"],
    });
    let content = if format == "blocks" { "blocks" } else { "markdown" };
    out[content] = live[content].clone();
    Ok(out)
}

/// TS: hub/convex/knowledgeTransport.ts:209-244, active pages then archived pages.
fn export_context(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    a: &Args,
    project: Option<&str>,
    folder: Option<&str>,
) -> AppResult<Value> {
    let mut stage = 0;
    let mut cursor = Value::Null;
    if let Some(raw) = text(a, "cursor", 36_000)?.filter(|c| !c.is_empty()) {
        let parsed: Value = serde_json::from_str(raw).map_err(|_| bad("Invalid export cursor"))?;
        if parsed.get("version").and_then(Value::as_f64) != Some(1.0)
            || !matches!(parsed.get("stage").and_then(Value::as_f64), Some(0.0 | 1.0))
            || !parsed.get("cursor").is_some_and(|c| c.is_null() || c.is_string())
        {
            return Err(bad("Invalid export cursor"));
        }
        stage = if parsed["stage"].as_f64() == Some(1.0) { 1 } else { 0 };
        cursor = parsed["cursor"].clone();
    }
    let limit = export_limit(a)?;
    let mut args = json!({ "workspaceId": str_of(me, "workspaceId"), "archived": stage == 1,
        "paginationOpts": { "numItems": limit, "cursor": cursor } });
    if let Some(project) = project {
        args["projectId"] = json!(project);
    }
    if let Some(folder) = folder {
        args["folderId"] = json!(folder);
    }
    let args: PageArgs = super::args::args(args)?;
    let mut scanned = page_for(ctx, r, me, &args)?.into_inner();
    let scanned_done = scanned["isDone"] == true;
    let done = scanned_done && stage == 1;
    scanned["isDone"] = json!(done);
    scanned["continueCursor"] = json!(if done {
        String::new()
    } else {
        format!(
            "{{\"version\":1,\"stage\":{},\"cursor\":{}}}",
            if scanned_done { 1 } else { stage },
            if scanned_done { Value::Null } else { scanned["continueCursor"].clone() }
        )
    });
    Ok(scanned)
}

// TS: hub/convex/knowledgeTransport.ts:149 caller. Source auth omits grantTokenHash.
fn caller(req: &Request, me: &Doc) -> KnowledgeCaller {
    match req.mcp_token_hash.filter(|hash| !hash.is_empty()) {
        Some(hash) => KnowledgeCaller { mcp_token_hash: Some(hash.into()), ..Default::default() },
        None => KnowledgeCaller {
            token_hash: Some(req.token_hash.into()),
            agent: Some(str_of(me, "name").into()),
            ..Default::default()
        },
    }
}

/// `...auth`: the caller's fields as an internal call takes them, only those it has.
fn auth(req: &Request, me: &Doc) -> Map<String, Value> {
    let c = caller(req, me);
    [("tokenHash", c.token_hash), ("agent", c.agent), ("mcpTokenHash", c.mcp_token_hash)]
        .into_iter()
        .filter_map(|(name, value)| Some((name.to_owned(), json!(value?))))
        .collect()
}

// TS: hub/convex/knowledgeTransport.ts:343-367 knowledge_import.
fn import_call(ctx: &ActionCtx, req: &Request, a: &Args, c: &Context) -> AppResult<Value> {
    let source_id = text(a, "sourceId", 500)?;
    let source_hash = text(a, "sourceHash", 500)?;
    let title = text(a, "title", 200)?;
    let (Some(source_id), Some(source_hash), Some(title)) =
        (source_id.filter(|s| !s.is_empty()), source_hash.filter(|s| !s.is_empty()), title.filter(|s| !s.is_empty()))
    else {
        return Err(bad("sourceId, sourceHash and title are required"));
    };
    let mut content = input(a)?;
    if let Some(markdown) = a.get("markdown").and_then(Value::as_str) {
        content["markdown"] = json!(without_title_heading(markdown, Some(title)));
    }
    // Preserve validation order: input, sourceUrl, expectedRevision, baseVersion, importValid.
    let source_url = text(a, "sourceUrl", 4000)?.map(str::to_owned);
    let expected_revision = version(a, "expectedRevision")?;
    let base_version = version(a, "baseVersion")?;
    let args: ImportArgs = super::args::args({
        let mut value = content;
        value["workspaceId"] = json!(str_of(&c.me, "workspaceId"));
        if let Some(project) = &c.project_id {
            value["projectId"] = json!(project);
        }
        if let Some(folder) = &c.folder_id {
            value["folderId"] = json!(folder);
        }
        value["title"] = json!(title);
        value["sourceId"] = json!(source_id);
        value["sourceHash"] = json!(source_hash);
        if let Some(url) = source_url {
            value["sourceUrl"] = json!(url);
        }
        if let Some(n) = expected_revision {
            value["expectedRevision"] = json!(n);
        }
        if let Some(n) = base_version {
            value["baseVersion"] = json!(n);
        }
        value
    })?;
    let mut result = import_document_for(ctx, &c.me, args, &caller(req, &c.me))?;
    result["id"] = result["docId"].clone();
    result["documentId"] = result["docId"].clone();
    Ok(result)
}

/// The Markdown of an exported page's blocks. A stored page can hold a table too large to lay out as a
/// page, since the editor never checks a table's size. Its Markdown is then made from its blocks directly,
/// as a revision's is, so the export still holds it whole (DECISIONS.md, 16 Dec 2026). Anything else
/// today's checks refuse fails the export as it does today, so the archive never holds a page that
/// would stop a restore part way. It is a read: nothing is written either way.
fn export_markdown(blocks: &Value) -> AppResult<String> {
    match blocks_node(blocks) {
        Ok(node) => document_markdown(&node),
        Err(_) if krnl_docs::document::holds_oversized_table(blocks) => {
            Ok(krnl_docs::blocknote::blocks_to_markdown(blocks.as_array().map(Vec::as_slice).unwrap_or_default()))
        }
        Err(error) => Err(error),
    }
}

// TS: hub/convex/knowledgeTransport.ts:368-392 knowledge_export.
fn export_call(ctx: &ActionCtx, req: &Request, c: &Context) -> AppResult<Value> {
    let auth = caller(req, &c.me);
    let page = c.page.as_ref().expect("an export context has a page");
    let mut documents = Vec::new();
    for d in page["page"].as_array().into_iter().flatten() {
        let e = export_page_for(ctx, &c.me, d["_id"].as_str().unwrap_or_default(), &auth)?;
        if e["linksComplete"] != true {
            return Err(bad("Document has too many links for complete recovery"));
        }
        let attachments = e["attachments"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|file| {
                ctx.query(|ctx, r| {
                    file_info(ctx, r, req, str_of(&c.me, "name"), file["storageId"].as_str().unwrap_or_default())
                })
            })
            .collect::<AppResult<Vec<_>>>()?;
        let blocks = archive_blocks(&e["blocks"], &attachments)?;
        let mut doc = e["doc"].clone();
        doc["id"] = e["doc"]["_id"].clone();
        doc["documentId"] = e["doc"]["_id"].clone();
        doc["markdown"] = json!(export_markdown(&blocks)?);
        doc["blocks"] = blocks;
        doc["revision"] = e["revision"].clone();
        doc["baseVersion"] = e["baseVersion"].clone();
        doc["links"] =
            json!(e["links"].as_array().into_iter().flatten().map(|d| json!({ "id": d["_id"] })).collect::<Vec<_>>());
        doc["attachments"] = json!(attachments
            .into_iter()
            .map(|mut file| {
                file["url"] = json!(format!("atlas://file/{}", file["storageId"].as_str().unwrap_or_default()));
                file
            })
            .collect::<Vec<_>>());
        documents.push(doc);
    }
    Ok(
        json!({ "documents": documents, "nextCursor": if page["isDone"] == true { Value::Null } else { page["continueCursor"].clone() }, "isDone": page["isDone"] }),
    )
}

/// TS: hub/convex/knowledgeTransport.ts:397-406 fileInfo. This query is never a public function. Its
/// arguments are the caller's alone (`callerArgs`, :17, `...auth` at :373), so the connection grant is
/// not checked here; the file's credential still carries it, as the action's root credential does.
fn file_info(ctx: &Ctx, r: &Read, req: &Request, agent: &str, storage_id: &str) -> AppResult<Value> {
    super::args::id_arg(storage_id, Table::Storage, "storageId")?;
    let file_ctx = Ctx::new(ctx.app, ctx.identity);
    let args = json!({});
    let person = req.mcp_token_hash.filter(|hash| !hash.is_empty());
    let caller = Request {
        token_hash: if person.is_some() { "" } else { req.token_hash },
        agent: if person.is_some() { "" } else { agent },
        action: "knowledge_export",
        args: &args,
        grant_token_hash: None,
        mcp_token_hash: person,
    };
    let me = member(&file_ctx, r, &caller, None)?
        .ok_or_else(|| AppError::app("unauthorized", "Check in before reading files"))?;
    let credential = match person {
        // The credential server/handler.ts:344 gives a person's call.
        Some(hash) => StorageCredential { token_hash: hash.to_owned(), agent: String::new(), mcp: true, grant: None },
        None => StorageCredential {
            token_hash: req.token_hash.to_owned(),
            agent: str_of(&me, "name").to_owned(),
            mcp: false,
            grant: req.grant_token_hash.map(str::to_owned),
        },
    };
    let file_ctx = file_ctx.with_credential(credential);
    Ok(super::files_access::read_file_for(&file_ctx, r, &me, storage_id)?.into_inner())
}

// TS: hub/convex/knowledgeTransport.ts:250 createWrite. Caller and absence are resolved here again.
fn create_write(ctx: &Ctx, w: &Write, req: &Request, content: &str) -> AppResult<Value> {
    let me = member(ctx, w, req, Some(w))?
        .ok_or_else(|| AppError::app("unauthorized", "The device caller is unavailable"))?;
    let a = object(req.args)?;
    workspace(&a, &me)?;
    let new_page = explicit_creation(&a)?;
    if a.contains_key("id") || version(&a, "expectedRevision")?.is_some() || version(&a, "baseVersion")?.is_some() {
        return Err(AppError::app("conflict", "Read the existing document before replacing it"));
    }
    let title = text(&a, "title", 200)?
        .map(js_trim)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| bad("A title is required for a new document"))?;
    let project = project_for(ctx, w, &me, text(&a, "project", 500)?)?;
    let folder = folder_for(&access(ctx, w, &me), project.as_ref(), text(&a, "folder", 500)?)?;
    if !new_page {
        let mut named = Map::new();
        named.insert("id".into(), json!(title));
        if let Some(project) = &project {
            named.insert("project".into(), project["_id"].clone());
        }
        match doc_for(ctx, w, &me, &named, true) {
            Ok(_) => return Err(AppError::app("conflict", "That document was created; read it before replacing it")),
            Err(AppError::App { code: "not_found", .. }) => {}
            Err(e) => return Err(e),
        }
    }
    let id = create_doc(
        ctx,
        w,
        &me,
        CreateDocArgs {
            title: Some(title.to_owned()),
            project_id: project.as_ref().map(|p| str_of(p, "_id").to_owned()),
            folder_id: folder.as_ref().map(|f| str_of(f, "_id").to_owned()),
            ..Default::default()
        },
        false,
    )?;
    let made = initialize_document(
        ctx,
        w,
        &id,
        str_of(&me, "_id"),
        content,
        "Agent document creation",
        RevisionKind::Created,
    )?;
    Ok(written(&id, &serde_json::to_value(made)?, true))
}

fn written(id: &str, result: &Value, created: bool) -> Value {
    json!({ "id": id, "documentId": id, "created": created, "revision": result["revision"], "baseVersion": result["baseVersion"] })
}

#[cfg(test)]
type CreateHook = Box<dyn FnOnce(&ActionCtx)>;
#[cfg(test)]
thread_local! {
    static BEFORE_CREATE: std::cell::RefCell<Option<CreateHook>> = const { std::cell::RefCell::new(None) };
}

// TS: hub/convex/knowledgeTransport.ts:310-342 doc_write/doc_restore
fn write_call(ctx: &ActionCtx, req: &Request, a: &Args, c: &Context) -> AppResult<Value> {
    let mode = text(a, "mode", 20)?.unwrap_or("replace");
    if mode != "replace" && mode != "append" {
        return Err(bad("mode must be replace or append"));
    }
    let mut content = match &c.historic {
        Some(h) if truthy(h.get("blocks")) => json!({ "blocks": h["blocks"] }),
        Some(h) => json!({ "markdown": revision_content(h.get("markdown").and_then(Value::as_str), h.get("blocks"))? }),
        None => input(a)?,
    };
    if req.action == "doc_write" && (c.doc.is_none() || mode == "replace") {
        if let Some(markdown) = content.get("markdown").and_then(Value::as_str) {
            let title = match c.doc.as_ref().and_then(|d| d.get("title")).and_then(Value::as_str) {
                Some(title) => Some(title),
                None => text(a, "title", 200)?,
            };
            content["markdown"] = json!(without_title_heading(markdown, title));
        }
    }
    // Restoring a revision too large to lay out says what to do instead (docs.rs `revision_refusal`).
    let input = c.historic.as_ref().map(|_| content.clone());
    let refusal = |error: AppError| match (&input, &c.doc) {
        (Some(input), Some(doc)) => super::docs::revision_refusal(|| str_of(doc, "title").to_owned(), input, error),
        _ => error,
    };
    let Some(doc) = &c.doc else {
        let prepared = prepare_document(content).map_err(refusal)?;
        #[cfg(test)]
        if let Some(hook) = BEFORE_CREATE.with(|h| h.borrow_mut().take()) {
            hook(ctx);
        }
        return ctx.mutation(|c, w| create_write(c, w, req, prepared["content"].as_str().unwrap()));
    };
    let id = str_of(doc, "_id");
    content["docId"] = json!(id);
    content.as_object_mut().unwrap().extend(auth(req, &c.me));
    if let Some(grant) = req.grant_token_hash {
        content["grantTokenHash"] = json!(grant);
    }
    content["mode"] = json!(if req.action == "doc_restore" { "replace" } else { mode });
    for key in ["expectedRevision", "baseVersion"] {
        if let Some(n) = version(a, key)? {
            content[key] = json!(n);
        }
    }
    content["reason"] = json!("Agent document edit");
    if let Some(h) = &c.historic {
        content["reason"] = json!(format!("Restore revision {}", super::database_shared::js_string(h.get("revision"))));
        content["kind"] = json!("restore");
        content["restoredFrom"] = h.get("revision").cloned().unwrap_or(Value::Null);
    }
    let wrote = write_document(ctx, content).map_err(refusal)?;
    Ok(written(id, &wrote, false))
}

/// TS: hub/convex/knowledgeTransport.ts:169-249 context, restore branch (no current page required).
fn restore_context(ctx: &Ctx, r: &Read, req: &Request) -> AppResult<Option<Doc>> {
    let Some(me) = member(ctx, r, req, None)? else { return Ok(None) };
    let a = object(req.args)?;
    workspace(&a, &me)?;
    let project = project_for(ctx, r, &me, text(&a, "project", 500)?)?;
    folder_for(&access(ctx, r, &me), project.as_ref(), text(&a, "folder", 500)?)?;
    Ok(Some(me))
}

/// TS: hub/convex/knowledgeTransport.ts:293-297 knowledge_restore.
fn restore_call(ctx: &ActionCtx, req: &Request, mut a: Args) -> AppResult<Value> {
    let mut me = ctx.query(|c, r| restore_context(c, r, req))?;
    if me.is_none() {
        ctx.mutation(|c, w| {
            if member(c, w, req, None)?.is_none() {
                agent_for(c, w, req.token_hash, req.agent, false)?;
            }
            Ok(())
        })?;
        me = ctx.query(|c, r| restore_context(c, r, req))?;
    }
    let me = me.ok_or_else(|| AppError::app("unauthorized", "The device caller is unavailable"))?;
    a.remove("workspaceId");
    a.insert("tokenHash".into(), json!(req.token_hash));
    a.insert("agent".into(), json!(str_of(&me, "name")));
    super::knowledge_restore::call(ctx, Value::Object(a))
}

#[cfg(test)]
mod tests;
