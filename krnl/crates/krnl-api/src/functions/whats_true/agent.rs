//! The docs tools (TS: hub/convex/whatsTrue.ts:514-565): an agent reads a project's docs in what's true?
//! with the project's token, through the one list of commands KRNL OS may send (`DOCS_TOOLS`), with only
//! the arguments each tool takes.
//!
//! A person's remote MCP connection (`mcpTokenHash`, :530-533) reaches these tools only through the
//! remote MCP endpoint (server/handler.ts:349, `person_call`); the agent dispatcher never passes one.

use krnl_core::{AppError, AppResult};
use krnl_store::Read;
use serde_json::{Map, Value};

use super::lib::{self, Answer};
use super::link_of;
use crate::access::{access, Level};
use crate::functions::agent_api::caller_for;
use crate::functions::agent_api::names::project_for;
use crate::functions::js::js_trim;
use crate::functions::str_of;
use crate::rpc::{ActionCtx, Ctx};

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

/// The agent asking, by the hash of its credential: a device key or a run's token, and the key behind an
/// OAuth connection when it came through one (TS :516-522, `callerArgs`).
pub(crate) struct Caller<'a> {
    pub(crate) token_hash: &'a str,
    pub(crate) agent: &'a str,
    pub(crate) grant_token_hash: Option<&'a str>,
}

/// Who asks (TS `callerArgs`, :516-522): an agent by its credential, or a person by the hash of their remote
/// MCP connection's access token (`mcpTokenHash`), which server/handler.ts:349 sends alone.
enum Asker<'a> {
    Agent(&'a Caller<'a>),
    Person(&'a str),
}

/// What a docs tool reads with: where, the sealed token, and the project's own id and workspace.
struct Context {
    project_id: String,
    workspace: String,
    origin: String,
    credential: Option<String>,
}

// TS: whatsTrue.ts:524-546 agentContext. The agent or connected person asking, the project they named (which
// they must be able to see, knowledge included), and its link.
fn agent_context(ctx: &Ctx, r: &Read, asker: &Asker, project: &str) -> AppResult<Context> {
    let me = match asker {
        // TS: whatsTrue.ts:530-533. A person's call has no `tokenHash` to refuse: the endpoint sends the
        // connection's alone.
        Asker::Person(mcp_token_hash) => {
            if mcp_token_hash.is_empty() {
                return Err(fail("forbidden", "This operation is unavailable to cloud clients"));
            }
            crate::functions::mcp_oauth::principal_for(ctx.app, r, mcp_token_hash)?
                .map(|p| p.member)
                .ok_or_else(|| fail("unauthorized", "OAuth access token is invalid or expired"))?
        }
        Asker::Agent(caller) => {
            if caller.token_hash.is_empty() {
                return Err(fail("unauthorized", "A device key is required"));
            }
            if let Some(grant) = caller.grant_token_hash {
                if !crate::functions::mcp_oauth::agent_grant_live(ctx.app, r, grant, caller.token_hash)? {
                    return Err(fail("forbidden", "This connection was revoked"));
                }
            }
            caller_for(ctx, r, caller.token_hash, caller.agent, false)?
                .me
                .ok_or_else(|| fail("unauthorized", "Check in before reading docs"))?
        }
    };
    let project = project_for(ctx, r, &me, Some(project))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("projectFor found no project for a name it was given")))?;
    let project_id = str_of(&project, "_id");
    if access(ctx, r, &me).perms(Some(project_id))?.docs < Level::View {
        return Err(fail("forbidden", "You need access to knowledge in this project"));
    }
    let Some(link) = link_of(r, str_of(&project, "workspaceId"), project_id)? else {
        return Err(fail(
            "not_found",
            format!(
                "{} has no docs linked. A person enables docs on the project's Docs page.",
                str_of(&project, "name")
            ),
        ));
    };
    Ok(Context {
        project_id: project_id.to_owned(),
        workspace: str_of(&project, "workspaceId").to_owned(),
        origin: super::link_text(&link, "origin")?.to_owned(),
        credential: link.get("credential").and_then(Value::as_str).map(str::to_owned),
    })
}

/// An agent's docs tool call, as the agent dispatcher sends it.
pub(crate) fn agent_call(ctx: &ActionCtx, caller: &Caller, action: &str, args: &Value) -> AppResult<Value> {
    call(ctx, &Asker::Agent(caller), action, args)
}

/// A person's docs tool call through their own remote MCP connection, `{ mcpTokenHash, action, args }` as
/// server/handler.ts:349 sends it.
pub(crate) fn person_call(ctx: &ActionCtx, mcp_token_hash: &str, action: &str, args: &Value) -> AppResult<Value> {
    call(ctx, &Asker::Person(mcp_token_hash), action, args)
}

// TS: whatsTrue.ts:548-565 agentCall. One docs tool call. Only the commands in DOCS_TOOLS are sent, with only
// the arguments each takes.
fn call(ctx: &ActionCtx, asker: &Asker, action: &str, args: &Value) -> AppResult<Value> {
    let Some(&(_, command, keys)) = lib::DOCS_TOOLS.iter().find(|(tool, ..)| *tool == action) else {
        return Err(fail("bad_request", "Unknown docs tool"));
    };
    let empty = Map::new();
    let a = args.as_object().unwrap_or(&empty);
    let Some(project) = a.get("project").and_then(Value::as_str).filter(|p| !js_trim(p).is_empty()) else {
        return Err(fail("bad_request", "Name the project: its name, key or id"));
    };
    let c = ctx.query(|ctx, r| agent_context(ctx, r, asker, project))?;
    let token = lib::open(&c.workspace, c.credential.as_deref(), &c.project_id)?;
    let data = match lib::remote(ctx.app, &c.origin, &token, command, lib::only(a, keys))? {
        Answer::Ok(data) => data,
        Answer::Refused { code, message } => {
            let code = match code.as_str() {
                "not_found" => "not_found",
                "unauthorized" => "forbidden",
                _ => "bad_request",
            };
            return Err(fail(code, format!("what's true?: {message}")));
        }
    };
    // An answer with no data is undefined in TS, which the agent's reply leaves out; here it is null.
    let data = data.unwrap_or(Value::Null);
    if action == "facts_get" {
        return lib::facts_answer(data, a);
    }
    Ok(data)
}

#[cfg(test)]
mod tests;
