//! hub/convex/knowledgeTransport.ts: rich document operations for a device's agents, which the
//! agent dispatcher sends here (its `RICH` actions). Device keys can read live pages with their
//! guards and restore archives. The other operations, and every call
//! with an OAuth token, stop with `unported!` by today's name.

use krnl_core::{unported, AppError, AppResult};
use krnl_store::{Doc, Read};
use serde_json::{json, Map, Value};

use super::agent_api::args::Args;
use super::agent_api::names::{folder_for, project_for};
use super::agent_api::{agent_for, caller_for};
use super::docs_node::read_document;
use super::js::js_len;
use super::knowledge::agent::doc_for;
use super::mcp_oauth::agent_grant_live;
use super::str_of;
use crate::access::{access, REVOKED_CONNECTION};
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

/// The caller, read-only: None when the name has never called before. TS: knowledgeTransport.ts:125
/// member, for a device key.
fn member(ctx: &Ctx, r: &Read, req: &Request) -> AppResult<Option<Doc>> {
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
    Ok(caller_for(ctx, r, req.token_hash, req.agent, false)?.me)
}

/// TS: knowledgeTransport.ts:156 workspace: a workspace the call names must be the caller's.
fn workspace(a: &Args, me: &Doc) -> AppResult<()> {
    match text(a, "workspaceId", 200)? {
        Some(w) if w != str_of(me, "workspaceId") => Err(AppError::app("not_found", "No such workspace")),
        _ => Ok(()),
    }
}

/// What `context` found for a read: the caller and the page. TS: knowledgeTransport.ts:172 context
fn context(ctx: &Ctx, r: &Read, req: &Request) -> AppResult<Option<(Doc, Doc)>> {
    let Some(me) = member(ctx, r, req)? else { return Ok(None) };
    let a = object(req.args)?;
    workspace(&a, &me)?;
    // These resolvers perform no mutations unless project creation is requested.
    let project = project_for(ctx, r, &me, text(&a, "project", 500)?)?;
    folder_for(&access(ctx, r, &me), project.as_ref(), text(&a, "folder", 500)?)?;
    let reference = match text(&a, "id", 500)? {
        Some(id) => Some(id),
        None => text(&a, "title", 200)?,
    };
    let reference = reference.filter(|r| !r.is_empty()).ok_or_else(|| bad("Give a document id or title"))?;
    let mut named = a.clone();
    named.insert("id".into(), json!(reference));
    let doc = doc_for(ctx, r, &me, &named, false)?.into_inner();
    Ok(Some((me, doc)))
}

/// TS: knowledgeTransport.ts:272 call
pub(crate) fn call(ctx: &ActionCtx, req: &Request) -> AppResult<Value> {
    let a = object(req.args)?;
    if req.action == "knowledge_restore" {
        return restore_call(ctx, req, a);
    }
    if req.action != "doc_read" {
        // The writes, imports, exports and restores are ported with the rest of this module.
        unported!("knowledgeTransport:call");
    }
    let mut c = ctx.query(|c, r| context(c, r, req))?;
    if c.is_none() {
        // TS: knowledgeTransport.ts:164 initializeCaller
        ctx.mutation(|c, w| {
            if member(c, w, req)?.is_none() {
                agent_for(c, w, req.token_hash, req.agent, false)?;
            }
            Ok(())
        })?;
        c = ctx.query(|c, r| context(c, r, req))?;
    }
    let Some((me, doc)) = c else { return Err(AppError::app("unauthorized", "The device caller is unavailable")) };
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

/// TS: hub/convex/knowledgeTransport.ts:169-249 context, restore branch (no current page required).
fn restore_context(ctx: &Ctx, r: &Read, req: &Request) -> AppResult<Option<Doc>> {
    let Some(me) = member(ctx, r, req)? else { return Ok(None) };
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
            if member(c, w, req)?.is_none() {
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
