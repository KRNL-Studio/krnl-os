//! hub/convex/knowledgeTransport.ts: rich document operations for a device's agents, which the
//! agent dispatcher sends here (its `RICH` actions). Device keys can read live pages with their
//! guards, write or restore revisions, and restore archives. The other operations, and every call
//! with an OAuth token, stop with `unported!` by today's name.

use std::sync::OnceLock;

use krnl_core::{unported, AppError, AppResult, Table};
use krnl_docs::revisions::{revision_content, RevisionKind};
use krnl_store::{Doc, Index, Read, Write};
use regex::Regex;
use serde_json::{json, Map, Value};

use super::agent_api::args::Args;
use super::agent_api::names::{folder_for, project_for};
use super::agent_api::{agent_for, caller_for};
use super::docs::{create_doc, CreateDocArgs};
use super::docs_node::{prepare_document, read_document, write_document};
use super::js::{js_len, js_trim, truthy};
use super::knowledge::agent::doc_for;
use super::knowledge::safe_integer;
use super::mcp_oauth::agent_grant_live;
use super::prosemirror::{initialize_document, unique_row};
use super::str_of;
use crate::access::{access, assert_can_at, Feature, Level, REVOKED_CONNECTION};
use crate::rpc::{ActionCtx, Ctx};

/// TS: knowledgeTransport.ts:25
pub(crate) const RICH_ACTIONS: [&str; 6] =
    ["doc_read", "doc_write", "doc_restore", "knowledge_import", "knowledge_export", "knowledge_restore"];

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// One call, as the dispatcher sends it (TS `RequestArgs` for a device key).
pub(crate) struct Request<'a> {
    pub token_hash: &'a str,
    pub agent: &'a str,
    pub action: &'a str,
    pub args: &'a Value,
    pub grant_token_hash: Option<&'a str>,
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

// TS: hub/convex/knowledgeTransport.ts:65 explicitCreation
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

// TS: hub/convex/knowledgeTransport.ts:75 withoutTitleHeading. The class is JavaScript's \s.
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

// TS: hub/convex/knowledgeTransport.ts:83 input
fn input(a: &Args) -> AppResult<Value> {
    let markdown = text(a, "markdown", 900_000)?;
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

/// The caller, read-only: None when the name has never called before. TS: knowledgeTransport.ts:125
/// member, for a device key.
fn member(ctx: &Ctx, r: &Read, req: &Request, record: Option<&Write>) -> AppResult<Option<Doc>> {
    if !RICH_ACTIONS.contains(&req.action) {
        return Err(bad("Unknown document operation"));
    }
    if req.token_hash.is_empty() {
        return Err(AppError::app("unauthorized", "A device key is required"));
    }
    if let Some(grant) = req.grant_token_hash {
        if !agent_grant_live(r, grant, req.token_hash)? {
            return Err(AppError::app("forbidden", REVOKED_CONNECTION));
        }
    }
    match record {
        Some(w) => Ok(Some(agent_for(ctx, w, req.token_hash, req.agent, false)?.1)),
        None => Ok(caller_for(ctx, r, req.token_hash, req.agent, false)?.me),
    }
}

/// TS: knowledgeTransport.ts:156 workspace: a workspace the call names must be the caller's.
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
}

/// TS: knowledgeTransport.ts:172 context, document branches only.
fn context(ctx: &Ctx, r: &Read, req: &Request) -> AppResult<Option<Context>> {
    let Some(me) = member(ctx, r, req, None)? else { return Ok(None) };
    let a = object(req.args)?;
    workspace(&a, &me)?;
    let new_page = req.action == "doc_write" && explicit_creation(&a)?;
    // These resolvers perform no mutations unless project creation is requested.
    let project = project_for(ctx, r, &me, text(&a, "project", 500)?)?;
    folder_for(&access(ctx, r, &me), project.as_ref(), text(&a, "folder", 500)?)?;
    if new_page {
        return Ok(Some(Context { me, doc: None, historic: None }));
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
    Ok(Some(Context { me, doc, historic }))
}

/// TS: knowledgeTransport.ts:272 call
pub(crate) fn call(ctx: &ActionCtx, req: &Request) -> AppResult<Value> {
    let a = object(req.args)?;
    if req.action == "knowledge_restore" {
        return restore_call(ctx, req, a);
    }
    if !["doc_read", "doc_write", "doc_restore"].contains(&req.action) {
        // Import and export are separate units.
        unported!("knowledgeTransport:call");
    }
    let mut c = ctx.query(|c, r| context(c, r, req))?;
    if c.is_none() {
        // TS: knowledgeTransport.ts:164 initializeCaller
        ctx.mutation(|c, w| {
            if member(c, w, req, None)?.is_none() {
                agent_for(c, w, req.token_hash, req.agent, false)?;
            }
            Ok(())
        })?;
        c = ctx.query(|c, r| context(c, r, req))?;
    }
    let Some(c) = c else { return Err(AppError::app("unauthorized", "The device caller is unavailable")) };
    if req.action != "doc_read" {
        return write_call(ctx, req, &a, &c);
    }
    let me = c.me;
    let doc = c.doc.unwrap();
    let format = text(&a, "format", 20)?.unwrap_or("markdown");
    if format != "markdown" && format != "blocks" {
        return Err(bad("format must be markdown or blocks"));
    }
    let live =
        read_document(ctx, json!({ "docId": doc["_id"], "tokenHash": req.token_hash, "agent": str_of(&me, "name") }))?;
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
    let Some(doc) = &c.doc else {
        let prepared = prepare_document(content)?;
        #[cfg(test)]
        if let Some(hook) = BEFORE_CREATE.with(|h| h.borrow_mut().take()) {
            hook(ctx);
        }
        return ctx.mutation(|c, w| create_write(c, w, req, prepared["content"].as_str().unwrap()));
    };
    let id = str_of(doc, "_id");
    content["docId"] = json!(id);
    content["tokenHash"] = json!(req.token_hash);
    content["agent"] = json!(str_of(&c.me, "name"));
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
    Ok(written(id, &write_document(ctx, content)?, false))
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
