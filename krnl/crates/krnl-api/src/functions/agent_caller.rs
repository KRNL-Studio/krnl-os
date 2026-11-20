//! Who an agent's call speaks for in an action of several steps, read again in each step. TS:
//! hub/convex/lib/agentCaller.ts

use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read};

use crate::access::REVOKED_CONNECTION;
use crate::functions::agent_api::caller_for;
use crate::functions::mcp_oauth::agent_grant_live;
use crate::rpc::Ctx;

/// Who an agent's call speaks for, in an action of several steps (GitHub, KOB-140; Releases, KOB-142). Each step
/// reads it again, so a run's token is sealed in every step the action runs. None is a person in the app.
/// TS: lib/agentCaller.ts:7-10 (caller, Caller)
pub(crate) struct Caller {
    pub(crate) token_hash: String,
    pub(crate) agent: String,
    pub(crate) grant_token_hash: Option<String>,
}

// TS: lib/agentCaller.ts:12-20 (agentMember)
/// The agent a caller names, or None for no caller (a person in the app).
pub(crate) fn agent_member(ctx: &Ctx, r: &Read, c: Option<&Caller>) -> AppResult<Option<Doc>> {
    let Some(c) = c else { return Ok(None) };
    if let Some(grant) = &c.grant_token_hash {
        if !agent_grant_live(ctx.app, r, grant, &c.token_hash)? {
            return Err(AppError::app("forbidden", REVOKED_CONNECTION));
        }
    }
    match caller_for(ctx, r, &c.token_hash, &c.agent, false)?.me {
        Some(me) => Ok(Some(me)),
        None => Err(AppError::app("unauthorized", "Check in first")),
    }
}
