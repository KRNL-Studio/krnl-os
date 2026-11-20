//! OAuth connections to the MCP server (hub/convex/mcpOAuth.ts). For now only the checks other
//! modules ask of a connection's token and the management of stored connections. Consent, exchange
//! and refresh are not ported yet.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Cursor, Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional, required};
use super::js::{js_slice, js_trim, truthy};
use super::many::each_once;
use super::mcp_config;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{in_workspace, is_admin, require_member, require_user, viewer_for};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("mcpOAuth:existingAgent", Run::Query(existing_agent)),
    ("mcpOAuth:list", Run::Query(list)),
    ("mcpOAuth:revoke", Run::Mutation(revoke)),
    ("mcpOAuth:revokeMany", Run::Mutation(revoke_many)),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExistingAgentArgs {
    workspace_id: String,
    name: String,
}

/// TS: hub/convex/mcpOAuth.ts:129-144 existingAgent. Only the invited key's permissions leave here.
fn existing_agent(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ExistingAgentArgs { workspace_id, name } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, r, &workspace_id)?;
    if !is_admin(&me) {
        return Ok(Visible::empty());
    }
    let name = js_slice(js_trim(&name), 60);
    // Both equality fields are fixed, so Read::first has the source index's creation/id order.
    let Some(member) = r.first(Table::Members, &[("workspaceId", json!(workspace_id)), ("name", json!(name))])? else {
        return Ok(Visible::empty());
    };
    let key_id = member.get("agent").and_then(|a| a.get("keyId")).and_then(Value::as_str).filter(|id| !id.is_empty());
    let key = match key_id {
        Some(id) => r.get(Table::ApiKeys, id)?,
        None => None,
    };
    let Some(key) =
        key.filter(|k| !truthy(member.get("removed")) && truthy(k.get("invited")) && !truthy(k.get("revoked")))
    else {
        return Ok(Visible::empty());
    };
    Ok(check(&viewer_for(&me), (member, key), &|v: &Viewer, (member, _): &(Doc, Doc)| in_workspace(v, member))
        .map(|row| row.map(|(_, key)| json!({ "perms": key.get("perms") })))
        .unwrap_or_else(Visible::empty))
}

/// TS: mcpOAuth.ts:56-61. Duplicate registrations fail `.unique()` rather than choosing a name.
fn client_for(r: &Read, client_id: &str) -> AppResult<Option<Doc>> {
    unique_in(r, &Index::get(Table::McpClients, "by_clientId")?.eq("clientId", client_id))
}

// This is the function's narrower validator, not paginationOptsValidator (no read-limit fields).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectionPage {
    num_items: f64,
    #[serde(deserialize_with = "required")]
    cursor: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    end_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    pagination_opts: ConnectionPage,
}

fn place(cursor: Option<&str>) -> AppResult<Option<Cursor>> {
    match cursor {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(c) => {
            Cursor::decode(c).map(Some).ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}")))
        }
    }
}

/// Stored connections belong to their consenting user, even after their membership/workspace goes.
/// TS: mcpOAuth.ts:520-571. Names are the two joins exposed by that owned grant, never whole rows.
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    // `args` checks only the outer object: serde would read `paginationOpts` from an array too.
    if !a.get("paginationOpts").is_some_and(Value::is_object) {
        return Err(AppError::BadArgs("paginationOpts must be an object".into()));
    }
    let ListArgs { pagination_opts: opts } = args(a)?;
    let user = require_user(ctx, r)?;
    if opts.num_items.fract() != 0.0 || !(1.0..=50.0).contains(&opts.num_items) {
        return Err(AppError::app("bad_request", "Invalid connection page size"));
    }
    if opts.cursor.as_deref() == Some("_end_cursor") {
        return Ok(
            Visible::empty().map(|_: Value| json!({ "page": [], "isDone": true, "continueCursor": "_end_cursor" }))
        );
    }
    let viewer = Viewer { user_id: str_of(&user, "_id").to_owned(), memberships: Default::default() };
    let own = |v: &Viewer, d: &Doc| str_of(d, "userId") == v.user_id;
    let after = place(opts.cursor.as_deref())?;
    let end = place(opts.end_cursor.as_deref())?;
    let range = Index::get(Table::McpGrants, "by_userId")?.eq("userId", viewer.user_id.as_str());
    let ix = range.index();
    let walk = r.walk(&range, Order::Desc, after.as_ref())?;
    let (rows, done, cursor) = match end {
        Some(end) => (
            walk.take_while(|d| !ix.is_past(d, &end, Order::Desc)).visible_take(&viewer, &own, usize::MAX),
            false,
            opts.end_cursor.unwrap_or_default(),
        ),
        None => {
            let (rows, more) = walk.visible_page(&viewer, &own, opts.num_items as usize);
            let cursor = match rows.last() {
                Some(last) if more => ix.cursor(last.get()).encode(),
                _ => "_end_cursor".to_owned(),
            };
            (rows, !more, cursor)
        }
    };
    let mut page = Vec::with_capacity(rows.len());
    for row in rows {
        let grant = row.get();
        let client = client_for(r, str_of(grant, "clientId"))?;
        let workspace = r.get(Table::Workspaces, str_of(grant, "workspaceId"))?;
        let mut entry = json!({
            "id": grant.get("_id"),
            "name": client.as_ref().and_then(|c| c.get("name")).unwrap_or(&json!("MCP client")),
            "workspaceId": grant.get("workspaceId"),
            "workspaceName": workspace.as_ref().and_then(|w| w.get("name")).unwrap_or(&json!("Removed workspace")),
            "scope": grant.get("scope"),
            "revoked": grant.contains_key("revokedAt"),
            "createdAt": grant.get("createdAt"),
        });
        if let Some(agent) = grant.get("agentName").filter(|a| truthy(Some(*a))) {
            entry["agent"] = agent.clone();
        }
        page.push(row.map(|_| entry));
    }
    Ok(Visible::from_rows(page).flatten().map(|page| json!({ "page": page, "isDone": done, "continueCursor": cursor })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevokeArgs {
    grant_id: String,
}

/// TS: mcpOAuth.ts:588-598. Retrying an owned revocation preserves its original timestamp.
fn revoke(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RevokeArgs { grant_id } = args(a)?;
    id_arg(&grant_id, Table::McpGrants, "grantId")?;
    let user = require_user(ctx, w)?;
    let grant = w.get(Table::McpGrants, &grant_id)?;
    let Some(grant) = grant.filter(|g| g.get("userId") == user.get("_id")) else {
        return Err(AppError::app("forbidden", "Not your connection"));
    };
    if !grant.contains_key("revokedAt") {
        w.patch(Table::McpGrants, &grant_id, fields(json!({ "revokedAt": now_ms() })))?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevokeManyArgs {
    grant_ids: Vec<String>,
}

/// TS: mcpOAuth.ts:574-586. One transaction; each distinct owned connection changes once.
fn revoke_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RevokeManyArgs { grant_ids } = args(a)?;
    for id in &grant_ids {
        id_arg(id, Table::McpGrants, "grantIds")?;
    }
    let user = require_user(ctx, w)?;
    each_once(&grant_ids, "connections", |id| {
        let grant = w.get(Table::McpGrants, id)?;
        let Some(grant) = grant.filter(|g| g.get("userId") == user.get("_id")) else {
            return Ok(Some("gone".into()));
        };
        if grant.contains_key("revokedAt") {
            return Ok(Some("already revoked".into()));
        }
        w.patch(Table::McpGrants, id, fields(json!({ "revokedAt": now_ms() })))?;
        Ok(None)
    })
}

/// The person behind a live OAuth connection that was not approved as an agent: TS principalFor's
/// answer, field for field.
#[allow(dead_code, reason = "filesAccess reads only its scope and member; T6's documentAccess is to read the rest")]
pub(crate) struct Principal {
    pub grant_id: String,
    pub scope: String,
    pub workspace_id: String,
    pub member_id: String,
    pub member: Doc,
    pub resource: String,
}

/// The address every OAuth grant is bound to, from configuration (D7). Unconfigured, it throws, as
/// mcpResource does, so a check that needs it fails rather than answering for some other address.
/// TS: hub/server/mcpConfig.ts:64 mcpResource
fn mcp_resource() -> AppResult<String> {
    mcp_config::mcp_resource(&mcp_config::process_env).map_err(|e| AppError::Internal(anyhow::anyhow!(e)))
}

/// The one row in an index range, as Convex's `.unique()` reads it: a second row is an error, not a
/// choice between them.
fn unique_in(r: &Read, range: &IndexRange) -> AppResult<Option<Doc>> {
    let mut rows = crate::access::take(r.walk(range, Order::Asc, None)?, 2, |_| true);
    if rows.len() > 1 {
        let ids: Vec<&str> = rows.iter().map(|d| str_of(d, "_id")).collect();
        return Err(AppError::Internal(anyhow::anyhow!(
            "unique() query returned more than one result from table {}: [{}, ...]",
            range.index().table().name(),
            ids.join(", ")
        )));
    }
    Ok(rows.pop())
}

/// The live grant and its consenting member. TS: hub/convex/mcpOAuth.ts:257 liveGrant
fn live_grant(r: &Read, token_hash: &str, resource: &dyn Fn() -> AppResult<String>) -> AppResult<Option<(Doc, Doc)>> {
    let Some(token) = unique_in(r, &Index::get(Table::McpTokens, "by_tokenHash")?.eq("tokenHash", token_hash))? else {
        return Ok(None);
    };
    if str_of(&token, "kind") != "access"
        || token.contains_key("revokedAt")
        // Today's schema makes expiresAt a number, which the core's store does not check.
        // Any other value counts as expired rather than being coerced as JavaScript would.
        || token.get("expiresAt").is_some_and(|at| at.as_f64().is_none_or(|at| at <= now_ms()))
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
pub(crate) fn principal_for(r: &Read, token_hash: &str) -> AppResult<Option<Principal>> {
    principal_at(r, token_hash, &mcp_resource)
}

/// principalFor with the resource given: `principal_for` passes mcpResource, and tests a fixed one.
/// TS: hub/convex/mcpOAuth.ts:271 principalFor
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
    let Some(ws) = r.get(Table::Workspaces, str_of(grant, "workspaceId"))? else { return Ok(None) };
    // Connections stop the moment the workspace's deletion is asked for (KOB-17).
    // TS: hub/convex/lib/access.ts:300 closingAt: (await ctx.db.get('workspaces', id))?.deletion?.at ?? null.
    if truthy(ws.get("deletion").and_then(|d| d.get("at"))) {
        return Ok(None);
    }
    Ok(Some(member))
}

#[cfg(test)]
mod tests;
