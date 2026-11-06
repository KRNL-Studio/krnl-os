//! OAuth connections to the MCP server (hub/convex/mcpOAuth.ts). For now only the checks other
//! modules ask of a connection's token; consent, exchange, refresh and revoke are not ported yet.

use krnl_core::{unported, AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::{json, Value};

use super::js::truthy;
use super::{now_ms, str_of};
use crate::access::{closing_at, unique};

/// The person behind a live OAuth connection that was not approved as an agent: TS principalFor's
/// answer, field for field.
#[allow(dead_code, reason = "T1's filesAccess and T6's documentAccess are its first callers")]
pub(crate) struct Principal {
    pub grant_id: String,
    pub scope: String,
    pub workspace_id: String,
    pub member_id: String,
    pub member: Doc,
    pub resource: String,
}

/// The address every OAuth grant is bound to, from ATLAS_PUBLIC_URL today. The core has no public
/// address yet, so it answers unported. TS: hub/server/mcpConfig.ts:64 mcpResource
fn mcp_resource() -> AppResult<String> {
    unported!("mcpConfig.ts mcpResource (the core has no public MCP address yet, KOB-325)")
}

/// The live grant and its consenting member. TS: hub/convex/mcpOAuth.ts:257 liveGrant
fn live_grant(r: &Read, token_hash: &str, resource: &dyn Fn() -> AppResult<String>) -> AppResult<Option<(Doc, Doc)>> {
    let Some(token) = unique(r, Table::McpTokens, &[("tokenHash", json!(token_hash))])? else { return Ok(None) };
    if str_of(&token, "kind") != "access"
        || token.contains_key("revokedAt")
        || token.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at <= now_ms())
    {
        return Ok(None);
    }
    let Some(grant) = r.get(Table::McpGrants, str_of(&token, "grantId"))? else { return Ok(None) };
    if grant.contains_key("revokedAt") || grant.get("resource") != Some(&json!(resource()?)) {
        return Ok(None);
    }
    // The consenting person stays a member, or the connection (theirs or their agent's) ends.
    let Some(member) = current_grant_member(r, &grant)? else { return Ok(None) };
    Ok(Some((grant, member)))
}

/// Checked in each read and final write transaction. This is always the consenting human; a
/// connection approved as an agent never acts as them. TS: hub/convex/mcpOAuth.ts:271 principalFor
#[allow(dead_code, reason = "T1's filesAccess and T6's documentAccess are its first callers")]
pub(crate) fn principal_for(r: &Read, token_hash: &str) -> AppResult<Option<Principal>> {
    principal_at(r, token_hash, &mcp_resource)
}

/// principalFor with the resource given: `principal_for` passes mcpResource, and tests a fixed one.
/// TS: hub/convex/mcpOAuth.ts:271 principalFor
#[allow(dead_code, reason = "T1's filesAccess and T6's documentAccess are its first callers")]
fn principal_at(r: &Read, token_hash: &str, resource: &dyn Fn() -> AppResult<String>) -> AppResult<Option<Principal>> {
    let Some((grant, member)) = live_grant(r, token_hash, resource)? else { return Ok(None) };
    if truthy(grant.get("agentKeyId")) {
        return Ok(None);
    }
    Ok(Some(Principal {
        grant_id: str_of(&grant, "_id").to_owned(),
        scope: str_of(&grant, "scope").to_owned(),
        workspace_id: str_of(&grant, "workspaceId").to_owned(),
        member_id: str_of(&member, "_id").to_owned(),
        member,
        resource: str_of(&grant, "resource").to_owned(),
    }))
}

/// Whether the OAuth connection behind an agent's credential is still live: its grant is unrevoked,
/// its consenting person still stands, and the key it speaks with is the one approved. Checked here
/// as well as at each dispatch, so a revoke stops file links and document writes already on their way.
/// TS: hub/convex/mcpOAuth.ts:286 agentGrantLive
pub(crate) fn agent_grant_live(r: &Read, grant_token_hash: &str, key_token_hash: &str) -> AppResult<bool> {
    agent_grant_live_at(r, grant_token_hash, key_token_hash, &mcp_resource)
}

/// agentGrantLive with the resource given: `agent_grant_live` passes mcpResource, and tests a fixed
/// one. TS: hub/convex/mcpOAuth.ts:286 agentGrantLive
fn agent_grant_live_at(
    r: &Read,
    grant_token_hash: &str,
    key_token_hash: &str,
    resource: &dyn Fn() -> AppResult<String>,
) -> AppResult<bool> {
    let Some((grant, _)) = live_grant(r, grant_token_hash, resource)? else { return Ok(false) };
    if !truthy(grant.get("agentKeyId")) {
        return Ok(false);
    }
    let key = r.get(Table::ApiKeys, str_of(&grant, "agentKeyId"))?;
    Ok(key.is_some_and(|key| {
        !truthy(key.get("revoked"))
            && key.get("tokenHash") == Some(&json!(key_token_hash))
            && key.get("workspaceId") == grant.get("workspaceId")
    }))
}

/// The consenting person still stands. TS: hub/convex/mcpOAuth.ts:304 currentGrantMember
fn current_grant_member(r: &Read, grant: &Doc) -> AppResult<Option<Doc>> {
    let Some(member) = r.get(Table::Members, str_of(grant, "memberId"))? else { return Ok(None) };
    if truthy(member.get("removed"))
        || str_of(&member, "kind") != "human"
        || member.get("userId") != grant.get("userId")
        || member.get("workspaceId") != grant.get("workspaceId")
    {
        return Ok(None);
    }
    // An account waiting to be deleted connects nothing (KOB-17).
    if r.get(Table::Users, str_of(grant, "userId"))?.is_none_or(|user| truthy(user.get("deletion"))) {
        return Ok(None);
    }
    if r.get(Table::Workspaces, str_of(grant, "workspaceId"))?.is_none() {
        return Ok(None);
    }
    // Connections stop the moment the workspace's deletion is asked for (KOB-17).
    if closing_at(r, str_of(grant, "workspaceId"))?.is_some_and(|at| at != 0.0 && !at.is_nan()) {
        return Ok(None);
    }
    Ok(Some(member))
}

#[cfg(test)]
mod tests;
