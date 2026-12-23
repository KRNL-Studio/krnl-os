//! OAuth connections to the MCP server (hub/convex/mcpOAuth.ts): a client registers, a person
//! consents, the client exchanges the code (PKCE) and refreshes it, and every request checks the
//! connection again.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_mcp::Permissions;
use krnl_store::{Cursor, Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::args::{args, id_arg, optional, required};
use super::database_form_limits::{
    limit, MCP_EXCHANGE, MCP_EXCHANGE_ALL, MCP_GRANT_EXCHANGE, MCP_REGISTER, MCP_REGISTER_ALL,
};
use super::js::{js_slice, js_trim, truthy};
use super::keys::{caller_key, new_secret, sha256};
use super::many::each_once;
use super::mcp_config::{self, known_scopes, same_resource};
use super::members::PermsArg;
use super::{fields, now_ms, spaces, str_of, Functions, Job, Jobs, Run};
use crate::access::{in_workspace, is_admin, require_member, require_user, viewer_for, workspace_scope, Perms};
use crate::rpc::{Ctx, Reply};
use crate::App;

pub mod rules;
use rules::{client_metadata, is_verifier, same_scope, text, AuthorizationRequest};
pub(crate) use rules::{is_secret, CODE_LIFE};

pub const FUNCTIONS: Functions = &[
    ("mcpOAuth:consent", Run::Mutation(consent)),
    ("mcpOAuth:existingAgent", Run::Query(existing_agent)),
    ("mcpOAuth:inspect", Run::Query(inspect)),
    ("mcpOAuth:list", Run::Query(list)),
    ("mcpOAuth:revoke", Run::Mutation(revoke)),
    ("mcpOAuth:revokeMany", Run::Mutation(revoke_many)),
];

pub const JOBS: Jobs = &[("mcpOAuth:expireClient", Job::Mutation(expire_client))];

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
///
/// A lookup that finds no client is still a read of the table, as TS's `streamNext` notes an empty
/// lookup (`global:mcpClients`): a connect screen that found none runs again when that client is
/// registered. A walk notes only the rows it gives, so the miss is noted with `first`, which does.
pub(super) fn client_for(r: &Read, client_id: &str) -> AppResult<Option<Doc>> {
    let found = unique_in(r, &Index::get(Table::McpClients, "by_clientId")?.eq("clientId", client_id))?;
    if found.is_none() {
        r.first(Table::McpClients, &[("clientId", json!(client_id))])?;
    }
    Ok(found)
}

/// An app's name as people are shown it. The app chose it, so only plain text gets through.
pub(crate) fn app_label(raw: &str) -> String {
    let clean: String = raw.chars().filter(|c| c.is_alphanumeric() || " ._()-+".contains(*c)).take(48).collect();
    let name = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        "MCP client".into()
    } else {
        name
    }
}

pub(crate) fn client_label(r: &Read, client_id: &str) -> AppResult<String> {
    Ok(client_for(r, client_id)?.map_or_else(|| "MCP client".into(), |c| app_label(str_of(&c, "name"))))
}

/// The name of the app behind a connection, such as Claude.
pub(crate) fn app_name(r: &Read, grant_id: &str) -> AppResult<Option<String>> {
    let Some(grant) = r.get(Table::McpGrants, grant_id)? else { return Ok(None) };
    client_label(r, str_of(&grant, "clientId")).map(Some)
}

// TS: hub/convex/mcpOAuth.ts:430-434
pub(crate) fn code_for(r: &Read, code: &str) -> AppResult<Option<Doc>> {
    let hash = sha256(code);
    unique_in(r, &Index::get(Table::McpCodes, "by_codeHash")?.eq("codeHash", hash.as_str()))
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

/// Whether `grant` is the caller's to see or revoke: theirs, and in the one workspace a limited sign-in
/// reaches (`workspace_scope`), so such a sign-in neither learns the account's other workspaces nor cuts
/// their connections.
pub(super) fn mine(ctx: &Ctx, user: &Doc, grant: &Doc) -> bool {
    grant.get("userId") == user.get("_id") && workspace_scope(ctx).is_none_or(|ws| str_of(grant, "workspaceId") == ws)
}

/// Whether a grant lets nothing in: revoked, or turned off in its one space of several.
fn over(grant: &Doc) -> bool {
    grant.contains_key("revokedAt") || truthy(grant.get("offAt"))
}

fn has_tokens(r: &Read, grant: &str) -> AppResult<bool> {
    let range = Index::get(Table::McpTokens, "by_grantId")?.eq("grantId", grant);
    Ok(!crate::access::take(r.walk(&range, Order::Asc, None)?, 1, |_| true).is_empty())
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
    let scope = workspace_scope(ctx);
    // A connection to all their spaces is one row. A sign-in limited to one workspace sees what it has there.
    // KRNL Cloud lists the ones it runs (krnl-cloud ais.rs).
    let own = |v: &Viewer, d: &Doc| {
        str_of(d, "userId") == v.user_id
            && !spaces::cloud::from_cloud(d)
            && scope.map_or_else(|| !spaces::is_part(d), |ws| str_of(d, "workspaceId") == ws)
    };
    let after = place(opts.cursor.as_deref())?;
    let end = place(opts.end_cursor.as_deref())?;
    let range = Index::get(Table::McpGrants, "by_userId")?.eq("userId", viewer.user_id.as_str());
    let ix = range.index();
    let end = r.resolve_index_end(&range, Order::Desc, end)?;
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
            "revoked": over(grant),
            "createdAt": grant.get("createdAt"),
            // Agreed to is not yet connected: the client is here once it has traded its code for tokens.
            "connected": !over(grant)
                && has_tokens(r, grant.get("parentId").and_then(Value::as_str).unwrap_or(str_of(grant, "_id")))?,
        });
        if spaces::covers_all(grant) {
            entry["everywhere"] = json!(true);
            entry["workspaceName"] = Value::Null;
            entry["off"] = json!(spaces::off_in(r, str_of(grant, "_id"))?);
        }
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
    let Some(grant) = grant.filter(|g| mine(ctx, &user, g)) else {
        return Err(AppError::app("forbidden", "Not your connection"));
    };
    if !over(&grant) {
        end(w, &grant)?;
    }
    Ok(Value::Null)
}

/// The connection ends, and so does what it was still asking for. One to all their spaces ends in each. In
/// one space of those, it is turned off there and goes on in the others.
fn end(w: &Write, grant: &Doc) -> AppResult<()> {
    let grant_id = str_of(grant, "_id");
    if spaces::enters_by_pass(grant) {
        return spaces::turn(w, grant, false);
    }
    if spaces::covers_all(grant) {
        for part in spaces::parts(w, grant_id)? {
            end_row(w, str_of(&part, "_id"))?;
        }
    }
    end_row(w, grant_id)
}

fn end_row(w: &Write, grant_id: &str) -> AppResult<()> {
    super::run_requests::end_for(w, "connectionId", grant_id)?;
    w.patch(Table::McpGrants, grant_id, fields(json!({ "revokedAt": now_ms() })))?;
    Ok(())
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
        let Some(grant) = grant.filter(|g| mine(ctx, &user, g)) else {
            return Ok(Some("gone".into()));
        };
        if over(&grant) {
            return Ok(Some("already revoked".into()));
        }
        end(w, &grant)?;
        Ok(None)
    })
}

/// The person behind a live OAuth connection that was not approved as an agent: TS principalFor's
/// answer, field for field.
#[allow(dead_code, reason = "principalFor's whole answer; its callers read the scope, workspace and member")]
pub(crate) struct Principal {
    pub grant_id: String,
    pub scope: String,
    pub workspace_id: String,
    pub member_id: String,
    pub member: Doc,
    pub resource: String,
    pub client_id: String,
    pub permissions: Permissions,
}

/// The address every OAuth grant is bound to, from the app's configuration (D7). Unconfigured, it throws,
/// as mcpResource does, so a check that needs it fails rather than answering for some other address.
/// TS: hub/server/mcpConfig.ts:64 mcpResource
pub(crate) fn mcp_resource(app: &App) -> AppResult<String> {
    app.mcp.resource().map_err(|e| AppError::Internal(anyhow::anyhow!(e)))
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

/// The grant a live access token belongs to, while it is not revoked.
fn token_grant(r: &Read, token_hash: &str, resource: &dyn Fn() -> AppResult<String>) -> AppResult<Option<Doc>> {
    let Some(token) = unique_in(r, &Index::get(Table::McpTokens, "by_tokenHash")?.eq("tokenHash", token_hash))? else {
        return Ok(None);
    };
    if str_of(&token, "kind") != "access" || token.contains_key("revokedAt") || expired(&token, now_ms()) {
        return Ok(None);
    }
    let Some(grant) = r.get(Table::McpGrants, str_of(&token, "grantId"))? else { return Ok(None) };
    if grant.contains_key("revokedAt") || grant.get("resource") != Some(&json!(resource()?)) {
        return Ok(None);
    }
    Ok(Some(grant))
}

/// The live connection to all of a person's spaces that a token belongs to. Which of them a call enters,
/// and as whom, is settled for each call (spaces.rs).
pub(crate) fn everywhere(r: &Read, token_hash: &str, resource: &str) -> AppResult<Option<Doc>> {
    let grant = token_grant(r, token_hash, &|| Ok(resource.to_owned()))?.filter(spaces::covers_all);
    match grant {
        Some(grant) if stands(r, &grant)? => Ok(Some(grant)),
        _ => Ok(None),
    }
}

/// Whether the person who approved a grant can still have it. One to all their spaces outlives any of them.
fn stands(r: &Read, grant: &Doc) -> AppResult<bool> {
    if !spaces::covers_all(grant) {
        return Ok(current_grant_member(r, grant)?.is_some());
    }
    Ok(r.get(Table::Users, str_of(grant, "userId"))?.is_some_and(|user| !truthy(user.get("deletion"))))
}

/// The live grant and its consenting member. TS: hub/convex/mcpOAuth.ts:257 liveGrant
fn live_grant(r: &Read, token_hash: &str, resource: &dyn Fn() -> AppResult<String>) -> AppResult<Option<(Doc, Doc)>> {
    let grant = match spaces::passed(r, token_hash, now_ms())? {
        Some(entered) => entered,
        None => token_grant(r, token_hash, resource)?.filter(|g| !spaces::covers_all(g)),
    };
    let Some(grant) = grant else { return Ok(None) };
    // The consenting person stays a member, or the connection (theirs or their agent's) ends.
    let Some(member) = current_grant_member(r, &grant)? else { return Ok(None) };
    Ok(Some((grant, member)))
}

/// Checked in each read and final write transaction. This is always the consenting human; a
/// connection approved as an agent never acts as them. TS: hub/convex/mcpOAuth.ts:271 principalFor
pub(crate) fn principal_for(app: &App, r: &Read, token_hash: &str) -> AppResult<Option<Principal>> {
    let_in(r, principal_at(r, token_hash, &|| mcp_resource(app))?)
}

/// The team may keep members' own AIs out. The connection stays, and each call hears why it is refused.
fn let_in(r: &Read, principal: Option<Principal>) -> AppResult<Option<Principal>> {
    if let Some(p) = &principal {
        spaces::assert_let_in(r, &p.member)?;
    }
    Ok(principal)
}

/// principalFor at the resource the MCP request was served with (mcpResource() from its configuration),
/// for a person's tool calls. TS: hub/convex/mcpOAuth.ts:271 principalFor
pub(crate) fn principal_with(r: &Read, token_hash: &str, resource: &str) -> AppResult<Option<Principal>> {
    let_in(r, principal_at(r, token_hash, &|| Ok(resource.to_owned()))?)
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
        client_id: str_of(&grant, "clientId").to_owned(),
        permissions: Permissions::stored(grant.get("permissions")),
    }))
}

/// Whether the OAuth connection behind an agent's credential is still live: its grant is unrevoked,
/// its consenting person still stands, and the key it speaks with is the one approved. Checked here
/// as well as at each dispatch, so a revoke stops file links and document writes already on their way.
/// TS: hub/convex/mcpOAuth.ts:286 agentGrantLive
pub(crate) fn agent_grant_live(app: &App, r: &Read, grant_token_hash: &str, key_token_hash: &str) -> AppResult<bool> {
    Ok(agent_grant(app, r, grant_token_hash, key_token_hash)?.is_some())
}

/// The live OAuth connection behind an agent's credential, with the person's settings on it.
pub(crate) fn agent_grant(app: &App, r: &Read, grant_token_hash: &str, key_hash: &str) -> AppResult<Option<Doc>> {
    agent_grant_at(r, grant_token_hash, key_hash, &|| mcp_resource(app))
}

/// agentGrantLive with the resource given: `agent_grant` passes mcpResource, and tests a fixed
/// one. TS: hub/convex/mcpOAuth.ts:286 agentGrantLive
fn agent_grant_at(
    r: &Read,
    grant_token_hash: &str,
    key_token_hash: &str,
    resource: &dyn Fn() -> AppResult<String>,
) -> AppResult<Option<Doc>> {
    let Some((grant, _)) = live_grant(r, grant_token_hash, resource)? else { return Ok(None) };
    if !truthy(grant.get("agentKeyId")) {
        return Ok(None);
    }
    let live = agent_key(r, &grant)?.is_some_and(|key| key.get("tokenHash") == Some(&json!(key_token_hash)));
    Ok(live.then_some(grant))
}

/// The key an agent's connection speaks with, while it works.
fn agent_key(r: &Read, grant: &Doc) -> AppResult<Option<Doc>> {
    let key = r.get(Table::ApiKeys, str_of(grant, "agentKeyId"))?;
    Ok(key.filter(|key| !truthy(key.get("revoked")) && key.get("workspaceId") == grant.get("workspaceId")))
}

/// How long a call its owner allowed may take.
const ALLOWED_LIFE: f64 = 10.0 * MINUTE;

/// A token the core makes for itself to run one call the connection's owner has just allowed. The
/// connection's own has often expired by then. It goes through every check a call goes through, is never
/// given out, and its row is deleted when the call ends. None when the connection has ended: revoked,
/// its person gone, or left so long that it could no longer refresh.
pub(super) fn token_for_allowed(app: &App, w: &Write, grant: &Doc) -> AppResult<Option<(String, Option<Doc>)>> {
    let id = str_of(grant, "_id");
    if spaces::enters_by_pass(grant) {
        let pass = spaces::pass_for_allowed(grant);
        return Ok(live_grant(w, &pass, &|| mcp_resource(app))?.map(|_| (pass, None)));
    }
    let now = now_ms();
    let range = Index::get(Table::McpTokens, "by_grantId")?.eq("grantId", id);
    let works = |t: &Doc| !expired(t, now) && !t.contains_key("revokedAt") && !t.contains_key("usedAt");
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    if w.walk(&range, Order::Desc, None)?.visible_take(&anyone, &|_: &Viewer, t: &Doc| works(t), 1).is_empty() {
        return Ok(None);
    }
    let token_hash = sha256(&new_secret("atlas_mcp_"));
    let token = json!({ "tokenHash": token_hash, "grantId": id, "kind": "access", "expiresAt": now + ALLOWED_LIFE });
    w.insert(Table::McpTokens, fields(token))?;
    let key = if truthy(grant.get("agentKeyId")) { Some(agent_key(w, grant)?) } else { None };
    if key == Some(None) || live_grant(w, &token_hash, &|| mcp_resource(app))?.is_none() {
        drop_token(w, &token_hash)?;
        return Ok(None);
    }
    Ok(Some((token_hash, key.flatten())))
}

pub(super) fn drop_token(w: &Write, token_hash: &str) -> AppResult<()> {
    if let Some(token) = unique_in(w, &Index::get(Table::McpTokens, "by_tokenHash")?.eq("tokenHash", token_hash))? {
        w.delete(Table::McpTokens, str_of(&token, "_id"))?;
    }
    Ok(())
}

/// The consenting person still stands. TS: hub/convex/mcpOAuth.ts:304 currentGrantMember
pub(super) fn current_grant_member(r: &Read, grant: &Doc) -> AppResult<Option<Doc>> {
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

/// `limiter` in mcpOAuth.ts:30 times the minute it counts in.
const MINUTE: f64 = 60_000.0;
/// `rules::CLIENT_LIFE` in ms.
const CLIENT_TTL: f64 = 24.0 * 60.0 * MINUTE;

/// The answer the OAuth endpoints relay when they refuse: `{ error }`.
fn refused(error: &str) -> AppResult<Value> {
    Ok(json!({ "error": error }))
}

/// A code's or token's `expiresAt <= Date.now()`. A missing one is not expired, as undefined <= now is
/// false; today's schema makes it a number, which the core's store does not check, so any other value
/// counts as expired rather than being coerced as JavaScript would.
fn expired(d: &Doc, now: f64) -> bool {
    d.get("expiresAt").is_some_and(|at| at.as_f64().is_none_or(|at| at <= now))
}

/// TS: mcpOAuth.ts:66 hasGrant
fn has_grant(r: &Read, client_id: &str) -> AppResult<bool> {
    let range = Index::get(Table::McpGrants, "by_clientId")?.eq("clientId", client_id);
    Ok(!crate::access::take(r.walk(&range, Order::Asc, None)?, 1, |_| true).is_empty())
}

/// Removes a registration nobody approved within a day. One that has a grant stays.
/// TS: mcpOAuth.ts:117 expireClient
fn expire_client(_app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let ExpireArgs { client_id } = args(a)?;
    if let Some(client) = client_for(w, &client_id)? {
        if !has_grant(w, &client_id)? {
            w.delete(Table::McpClients, str_of(&client, "_id"))?;
        }
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExpireArgs {
    client_id: String,
}

/// Registers a public client (RFC 7591), charged to the caller's address and to every caller together.
/// TS: mcpOAuth.ts:367 register
pub(crate) fn register(w: &Write, client_ip: Option<&str>, args: &Value) -> AppResult<Value> {
    register_at(w, client_ip, args, now_ms())
}

/// `register` at the time `now`, which the limiter and the row read.
fn register_at(w: &Write, client_ip: Option<&str>, args: &Value, now: f64) -> AppResult<Value> {
    let key = caller_key(client_ip);
    if limit(w, &MCP_REGISTER, &key, 1.0, now)?.is_err() || limit(w, &MCP_REGISTER_ALL, "", 1.0, now)?.is_err() {
        return refused("temporarily_unavailable");
    }
    let Some((name, redirects)) = client_metadata(args) else { return refused("invalid_client_metadata") };
    let client_id = new_secret(rules::CLIENT);
    w.insert(
        Table::McpClients,
        fields(json!({ "clientId": client_id, "name": name, "redirectUris": redirects, "createdAt": now })),
    )?;
    crate::scheduler::run_after(w, CLIENT_TTL, "mcpOAuth:expireClient", json!({ "clientId": client_id }))?;
    Ok(rules::registered(&client_id, &name, &redirects, (now / 1000.0).floor() as i64))
}

/// Exchanges an authorization code (with its PKCE verifier) or a refresh token for a new access and
/// refresh token. A code or refresh token used twice revokes its whole grant. `resource` is
/// mcpResource(), from the configuration the request was served with. TS: mcpOAuth.ts:411 exchange
pub(crate) fn exchange(w: &Write, client_ip: Option<&str>, args: &Value, resource: &str) -> AppResult<Value> {
    exchange_at(w, client_ip, args, &now_ms, &|| Ok(resource.to_owned()))
}

/// `exchange` with a clock and mcpResource given.
fn exchange_at(
    w: &Write,
    client_ip: Option<&str>,
    args: &Value,
    now: &dyn Fn() -> f64,
    mcp_resource: &dyn Fn() -> AppResult<String>,
) -> AppResult<Value> {
    let key = caller_key(client_ip);
    // TS: hub/convex/mcpOAuth.ts:415-417 checks each limiter at the time of the call.
    if limit(w, &MCP_EXCHANGE, &key, 1.0, now())?.is_err() || limit(w, &MCP_EXCHANGE_ALL, "", 1.0, now())?.is_err() {
        return refused("temporarily_unavailable");
    }
    let Some(args) = args.as_object() else { return refused("invalid_request") };
    let client_id = text(args, "client_id");
    if client_id.is_empty()
        || client_for(w, client_id)?.is_none()
        || !same_resource(Some(text(args, "resource")), &mcp_resource()?)
    {
        return refused("invalid_grant");
    }
    let resource = json!(mcp_resource()?);
    let client = json!(client_id);
    let grant_id: String;
    let mut family = json!(new_secret("family_"));
    match args.get("grant_type") {
        Some(t) if t == "authorization_code" => {
            let verifier = text(args, "code_verifier");
            let code = text(args, "code");
            if !is_verifier(verifier) || !is_secret(code, "atlas_code_") {
                return refused("invalid_grant");
            }
            let authorization = code_for(w, code)?;
            let challenge = json!(rules::challenge_of(verifier));
            // TS: hub/convex/mcpOAuth.ts:430-448 checks expiry after lookup and PKCE.
            let Some(authorization) = authorization.filter(|a| {
                !expired(a, now())
                    && a.get("clientId") == Some(&client)
                    && a.get("redirectUri") == args.get("redirect_uri")
                    && a.get("resource") == Some(&resource)
                    && a.get("challenge") == Some(&challenge)
            }) else {
                return refused("invalid_grant");
            };
            let grant = w.get(Table::McpGrants, str_of(&authorization, "grantId"))?;
            let Some(grant) = grant.filter(|g| !g.contains_key("revokedAt")) else { return refused("invalid_grant") };
            if !stands(w, &grant)? {
                return refused("invalid_grant");
            }
            if authorization.contains_key("usedAt") {
                w.patch(Table::McpGrants, str_of(&authorization, "grantId"), fields(json!({ "revokedAt": now() })))?;
                return refused("invalid_grant");
            }
            if !same_scope(args, str_of(&grant, "scope")) {
                return refused("invalid_scope");
            }
            // Checked before the code is spent, so a rate-limited exchange can be retried with the same code.
            if limit(w, &MCP_GRANT_EXCHANGE, str_of(&grant, "_id"), 1.0, now())?.is_err() {
                return refused("temporarily_unavailable");
            }
            w.patch(Table::McpCodes, str_of(&authorization, "_id"), fields(json!({ "usedAt": now() })))?;
            grant_id = str_of(&authorization, "grantId").to_owned();
        }
        Some(t) if t == "refresh_token" => {
            let refresh = text(args, "refresh_token");
            if !is_secret(refresh, "atlas_refresh_") {
                return refused("invalid_grant");
            }
            let hash = sha256(refresh);
            let token = unique_in(w, &Index::get(Table::McpTokens, "by_tokenHash")?.eq("tokenHash", hash.as_str()))?;
            // TS: hub/convex/mcpOAuth.ts:464-470 checks expiry after lookup.
            let Some(token) =
                token.filter(|t| str_of(t, "kind") == "refresh" && !expired(t, now()) && !t.contains_key("revokedAt"))
            else {
                return refused("invalid_grant");
            };
            let grant = w.get(Table::McpGrants, str_of(&token, "grantId"))?;
            let Some(grant) = grant.filter(|g| {
                g.get("clientId") == Some(&client)
                    && g.get("resource") == Some(&resource)
                    && !g.contains_key("revokedAt")
            }) else {
                return refused("invalid_grant");
            };
            // A replay invalidates the whole authorization, including its newer access/refresh tokens.
            if token.contains_key("usedAt") {
                w.patch(Table::McpGrants, str_of(&grant, "_id"), fields(json!({ "revokedAt": now() })))?;
                return refused("invalid_grant");
            }
            if !same_scope(args, str_of(&grant, "scope")) {
                return refused("invalid_scope");
            }
            // KRNL Cloud is taking it over. The client tries again and finds it there.
            if spaces::cloud::moving(&grant, now()) {
                return refused("temporarily_unavailable");
            }
            if limit(w, &MCP_GRANT_EXCHANGE, str_of(&grant, "_id"), 1.0, now())?.is_err() {
                return refused("temporarily_unavailable");
            }
            w.patch(Table::McpTokens, str_of(&token, "_id"), fields(json!({ "usedAt": now() })))?;
            grant_id = str_of(&token, "grantId").to_owned();
            family = token.get("family").cloned().unwrap_or(Value::Null);
        }
        _ => return refused("unsupported_grant_type"),
    }
    let grant = w.get(Table::McpGrants, &grant_id)?;
    let Some(grant) = grant.filter(|g| {
        !g.contains_key("revokedAt") && g.get("clientId") == Some(&client) && g.get("resource") == Some(&resource)
    }) else {
        return refused("invalid_grant");
    };
    if !stands(w, &grant)? {
        return refused("invalid_grant");
    }
    let access = new_secret("atlas_mcp_");
    let refresh = new_secret("atlas_refresh_");
    // TS: hub/convex/mcpOAuth.ts:494-508 computes expiry separately after hashing each token.
    for (secret, kind, lifetime) in [(&access, "access", 15.0 * MINUTE), (&refresh, "refresh", 30.0 * 86_400_000.0)] {
        let token_hash = sha256(secret);
        let expires_at = now() + lifetime;
        let mut token =
            fields(json!({ "tokenHash": token_hash, "grantId": grant_id, "kind": kind, "expiresAt": expires_at }));
        // `{ …, family }` leaves out a family that is undefined.
        if !family.is_null() {
            token.insert("family".into(), family.clone());
        }
        w.insert(Table::McpTokens, token)?;
    }
    Ok(rules::issued(&access, &refresh, str_of(&grant, "scope")))
}

/// Who a live OAuth access token is, as handler.ts asks for each MCP request. TS: mcpOAuth.ts:327 returns
pub(crate) struct Authenticated {
    pub grant_id: String,
    pub scope: String,
    pub workspace_id: String,
    pub member_id: String,
    pub token_hash: String,
    /// Approved as an agent: speak as it, by its key's hash.
    pub agent: Option<AgentKey>,
    pub client_id: String,
    /// The consenting person's name.
    pub person: String,
    pub permissions: Permissions,
}

/// The agent a connection was approved as, and the hash of the key made for it.
pub(crate) struct AgentKey {
    pub name: String,
    pub token_hash: String,
}

/// TS: mcpOAuth.ts:325 authenticate. `resource` is the one handler.ts passes: mcpResource().
pub(crate) fn authenticate(r: &Read, token_hash: &str, resource: &str) -> AppResult<Option<Authenticated>> {
    authenticate_at(r, token_hash, resource, &|| Ok(resource.to_owned()))
}

/// `authenticate` with mcpResource given.
fn authenticate_at(
    r: &Read,
    token_hash: &str,
    resource: &str,
    mcp_resource: &dyn Fn() -> AppResult<String>,
) -> AppResult<Option<Authenticated>> {
    if resource != mcp_resource()? {
        return Ok(None);
    }
    if let Some((grant, member)) = live_grant(r, token_hash, mcp_resource)?.filter(|(g, _)| truthy(g.get("agentKeyId")))
    {
        let Some(key) = agent_key(r, &grant)? else { return Ok(None) };
        // `grant.agentName ?? key.label`
        let name = grant.get("agentName").filter(|n| !n.is_null()).or(key.get("label"));
        let (Some(Value::String(name)), Some(Value::String(key_hash))) = (name, key.get("tokenHash")) else {
            return Err(AppError::Internal(anyhow::anyhow!(
                "mcpOAuth:authenticate: the agent's name or key is not text"
            )));
        };
        return Ok(Some(Authenticated {
            grant_id: str_of(&grant, "_id").to_owned(),
            scope: str_of(&grant, "scope").to_owned(),
            workspace_id: str_of(&grant, "workspaceId").to_owned(),
            member_id: str_of(&member, "_id").to_owned(),
            token_hash: token_hash.to_owned(),
            agent: Some(AgentKey { name: name.clone(), token_hash: key_hash.clone() }),
            client_id: str_of(&grant, "clientId").to_owned(),
            person: str_of(&member, "name").to_owned(),
            permissions: Permissions::stored(grant.get("permissions")),
        }));
    }
    Ok(principal_at(r, token_hash, mcp_resource)?.map(|p| Authenticated {
        grant_id: p.grant_id,
        scope: p.scope,
        workspace_id: p.workspace_id,
        member_id: p.member_id,
        token_hash: token_hash.to_owned(),
        agent: None,
        client_id: p.client_id,
        person: str_of(&p.member, "name").to_owned(),
        permissions: p.permissions,
    }))
}

/* ------------------------------------------------------------------ consent */

/// TS: hub/convex/mcpOAuth.ts:71-73 stillOpen
fn still_open(r: &Read, client: &Doc, now: f64) -> AppResult<bool> {
    // `Date.now() - client.createdAt < CLIENT_TTL`
    let fresh = client.get("createdAt").and_then(Value::as_f64).is_some_and(|at| now - at < CLIENT_TTL);
    Ok(fresh || has_grant(r, str_of(client, "clientId"))?)
}

fn request_valid(a: &AuthorizationRequest, redirects: Option<&Value>, resource: &str) -> bool {
    a.valid(redirects.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str), resource)
}

/// Whether a request that passed its checks asks to edit.
fn asks_to_write(requested_scope: Option<&str>) -> bool {
    known_scopes(requested_scope).is_some_and(|s| s.contains("write"))
}

// TS: mcpOAuth.ts:14-22 requestArgs
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InspectArgs {
    client_id: String,
    redirect_uri: String,
    resource: String,
    challenge: String,
    response_type: String,
    challenge_method: String,
    #[serde(default, deserialize_with = "optional")]
    requested_scope: Option<String>,
}

// TS: hub/convex/mcpOAuth.ts:103-104
fn inspect_client(
    r: &Read,
    a: &InspectArgs,
    now: &dyn Fn() -> f64,
    mcp_resource: &dyn Fn() -> AppResult<String>,
) -> AppResult<Option<Doc>> {
    let request = AuthorizationRequest {
        redirect_uri: &a.redirect_uri,
        resource: &a.resource,
        challenge: &a.challenge,
        response_type: &a.response_type,
        challenge_method: &a.challenge_method,
        requested_scope: a.requested_scope.as_deref(),
    };
    let Some(client) = client_for(r, &a.client_id)? else { return Ok(None) };
    if !request_valid(&request, client.get("redirectUris"), &mcp_resource()?) || !still_open(r, &client, now())? {
        return Ok(None);
    }
    Ok(Some(client))
}

/// The same registration checks as inspect, for the desktop's hand-off before the person reviews it.
pub(crate) fn handoff_request_valid(app: &App, r: &Read, a: &Map<String, Value>) -> AppResult<bool> {
    Ok(inspect_client(r, &args(Value::Object(a.clone()))?, &now_ms, &|| mcp_resource(app))?.is_some())
}

/// Whether this sign-in, on this core, can connect an app to more than one workspace. KRNL Cloud's control plane
/// does it for the workspaces that it runs (docs/spaces.md).
fn covers_more(ctx: &Ctx) -> bool {
    workspace_scope(ctx).is_none() && ctx.app.provisioned_workspace.is_none()
}

/// Validate before presenting consent. No caller-provided origin can change the audience.
/// TS: mcpOAuth.ts:87-112 inspect
fn inspect(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    inspect_at(ctx, r, a, &now_ms, &|| mcp_resource(ctx.app))
}

fn inspect_at(
    ctx: &Ctx,
    r: &Read,
    a: Value,
    now: &dyn Fn() -> f64,
    mcp_resource: &dyn Fn() -> AppResult<String>,
) -> Reply {
    let a: InspectArgs = args(a)?;
    require_user(ctx, r)?;
    let Some(client) = inspect_client(r, &a, now, mcp_resource)? else { return Ok(Visible::empty()) };
    // `new URL(args.redirectUri).hostname`: requestValid has parsed it already.
    let host = url::Url::parse(&a.redirect_uri).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
    let reply = json!({
        "name": client.get("name"),
        "redirectUri": a.redirect_uri,
        "host": host,
        "verifiedAs": mcp_config::verified_app(&a.redirect_uri),
        "resource": mcp_resource()?,
        "canWrite": asks_to_write(a.requested_scope.as_deref()),
        // Whether a yes here can be for all of the person's spaces.
        "everywhere": covers_more(ctx),
    });
    // Nobody's rows: the client's own registration and the configured audience, for anyone signed in.
    Ok(Visible::empty().map(|_: Value| reply))
}

/// The scope a person grants. TS: mcpOAuth.ts:13 scopeV
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum GrantScope {
    Read,
    Write,
}

/// Whom the client joins as. TS: mcpOAuth.ts:209 `as`
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum JoinAs {
    Me,
    Agent,
}

// TS: mcpOAuth.ts:203-212
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ConsentArgs {
    client_id: String,
    redirect_uri: String,
    resource: String,
    challenge: String,
    response_type: String,
    challenge_method: String,
    #[serde(default, deserialize_with = "optional")]
    requested_scope: Option<String>,
    workspace_id: String,
    scope: GrantScope,
    // 'agent': the client joins as its own agent member (check in, chat, issues), not as the person.
    #[serde(default, rename = "as", deserialize_with = "optional")]
    join_as: Option<JoinAs>,
    #[serde(default, deserialize_with = "optional")]
    agent_name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    agent_perms: Option<PermsArg>,
    /// Works in all of the person's spaces, those they join later too (spaces.rs).
    #[serde(default)]
    everywhere: bool,
}

impl ConsentArgs {
    pub(super) fn checked(value: Value) -> AppResult<Self> {
        let a: Self = args(value)?;
        id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
        Ok(a)
    }
}

/// The person approves the request for one workspace, as themself or as an agent, and the client is given
/// a code for it. TS: mcpOAuth.ts:203-257 consent
pub(crate) fn consent(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    consent_at(ctx, w, a, &now_ms, &|| mcp_resource(ctx.app))
}

fn consent_at(
    ctx: &Ctx,
    w: &Write,
    a: Value,
    now: &dyn Fn() -> f64,
    mcp_resource: &dyn Fn() -> AppResult<String>,
) -> AppResult<Value> {
    let a = ConsentArgs::checked(a)?;
    let user = require_user(ctx, w)?;
    let member = require_member(ctx, w, &a.workspace_id)?;
    if str_of(&member, "kind") != "human"
        || member.get("userId") != user.get("_id")
        || w.get(Table::Workspaces, &a.workspace_id)?.is_none()
    {
        return Err(AppError::app("forbidden", "A current human membership is required"));
    }
    let request = AuthorizationRequest {
        redirect_uri: &a.redirect_uri,
        resource: &a.resource,
        challenge: &a.challenge,
        response_type: &a.response_type,
        challenge_method: &a.challenge_method,
        requested_scope: a.requested_scope.as_deref(),
    };
    let client = client_for(w, &a.client_id)?;
    let Some(client) = client else { return Err(AppError::app("bad_request", "Invalid OAuth request")) };
    if !request_valid(&request, client.get("redirectUris"), &mcp_resource()?)
        || !still_open(w, &client, now())?
        || (a.scope == GrantScope::Write && !asks_to_write(a.requested_scope.as_deref()))
    {
        return Err(AppError::app("bad_request", "Invalid OAuth request"));
    }
    let mut agent = None;
    if a.join_as == Some(JoinAs::Agent) {
        if !is_admin(&member) {
            return Err(AppError::app("forbidden", "Only an owner or admin can connect an agent"));
        }
        if a.scope != GrantScope::Write {
            return Err(AppError::app("bad_request", "An agent connection needs edit access"));
        }
        let name = a.agent_name.as_deref().unwrap_or(str_of(&client, "name"));
        agent = Some(agent_key_for(w, &member, name, a.agent_perms.map(Perms::from))?);
    }
    if a.everywhere && (agent.is_some() || !covers_more(ctx)) {
        return Err(AppError::app("bad_request", "This connection is for one workspace"));
    }
    let resource = mcp_resource()?;
    let mut grant = fields(json!({
        "clientId": client.get("clientId"),
        "userId": user.get("_id"),
        "memberId": member.get("_id"),
        "workspaceId": a.workspace_id,
        "scope": if a.scope == GrantScope::Write { "write" } else { "read" },
        "resource": resource,
        "createdAt": now(),
    }));
    if let Some((key_id, name)) = agent {
        grant.insert("agentKeyId".into(), json!(key_id));
        grant.insert("agentName".into(), json!(name));
    }
    // Connecting the same app again keeps what this person last let it do.
    if a.everywhere {
        grant.remove("memberId");
        grant.remove("workspaceId");
        grant.insert("everywhere".into(), json!(true));
    } else if let Some(kept) = last_permissions(w, &grant)? {
        grant.insert("permissions".into(), kept);
    }
    let grant_id = w.insert(Table::McpGrants, grant)?;
    let code = new_secret("atlas_code_");
    // TS: hub/convex/mcpOAuth.ts:244-252 starts the two-minute lifetime after hashing the code.
    let code_hash = sha256(&code);
    w.insert(
        Table::McpCodes,
        fields(json!({
            "codeHash": code_hash,
            "grantId": grant_id,
            "clientId": client.get("clientId"),
            "redirectUri": a.redirect_uri,
            "resource": resource,
            "challenge": a.challenge,
            "expiresAt": now() + CODE_LIFE.as_millis() as f64,
        })),
    )?;
    Ok(json!({ "code": code, "redirectUri": a.redirect_uri }))
}

/// The settings on this person's newest connection of the same app to the same workspace, as the same agent.
pub(super) fn last_permissions(r: &Read, grant: &Doc) -> AppResult<Option<Value>> {
    let range = Index::get(Table::McpGrants, "by_userId")?.eq("userId", str_of(grant, "userId"));
    let same = |g: &Doc| ["clientId", "workspaceId", "agentName"].iter().all(|k| g.get(*k) == grant.get(*k));
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let last = r.walk(&range, Order::Desc, None)?.visible_take(&anyone, &|_: &Viewer, g: &Doc| same(g), 1).pop();
    Ok(last.and_then(|g| g.into_inner().remove("permissions")))
}

/// The agent's workspace-wide grant is the one its connection manages: approving the agent again sets it to
/// the access chosen this time. Project grants (separately configured overrides) are left alone.
/// TS: mcpOAuth.ts:148-155 setConnectionGrant
fn set_connection_grant(w: &Write, member: &Doc, perms: &Value) -> AppResult<()> {
    let row = w.first(Table::Grants, &[("memberId", json!(member.get("_id"))), ("projectId", Value::Null)])?;
    match row {
        Some(row) => {
            w.patch(Table::Grants, str_of(&row, "_id"), fields(json!({ "perms": perms })))?;
        }
        None => {
            w.insert(
                Table::Grants,
                fields(
                    json!({ "workspaceId": member.get("workspaceId"), "memberId": member.get("_id"), "perms": perms }),
                ),
            )?;
        }
    }
    Ok(())
}

/// The invited key a connection approved as an agent speaks with, and the agent's name. Approving the same
/// name again (a reconnect) keeps the same agent and its history. Its access changes only to what the person
/// chose this time: with nothing chosen, the key keeps what it had (a replacement for a revoked key too), and
/// an agent with no past starts with edit access. TS: mcpOAuth.ts:161-201 agentKeyFor
fn agent_key_for(w: &Write, me: &Doc, raw: &str, chosen: Option<Perms>) -> AppResult<(String, String)> {
    let name = js_slice(js_trim(raw), 60);
    if name.is_empty() || name.contains(['<', '>', '\n']) {
        return Err(AppError::app("bad_request", "Name the agent"));
    }
    let existing = w.first(Table::Members, &[("workspaceId", json!(me.get("workspaceId"))), ("name", json!(name))])?;
    if existing.as_ref().is_some_and(|e| str_of(e, "kind") == "human") {
        return Err(AppError::app("conflict", format!("\"{name}\" is a person here; pick another name")));
    }
    if existing.as_ref().is_some_and(|e| truthy(e.get("removed"))) {
        return Err(AppError::app("forbidden", format!("{name} was removed from this workspace; pick another name")));
    }
    let chosen = chosen.map(|p| json!(p));
    let mut before = None;
    if let Some(existing) = &existing {
        let key_id = existing.get("agent").and_then(|a| a.get("keyId")).filter(|k| truthy(Some(k)));
        let key = match key_id.and_then(Value::as_str) {
            Some(id) => w.get(Table::ApiKeys, id)?,
            None => None,
        };
        let Some(key) = key.filter(|k| truthy(k.get("invited"))) else {
            return Err(AppError::app(
                "conflict",
                format!("{name} is an agent on one of your devices; pick another name"),
            ));
        };
        if !truthy(key.get("revoked")) {
            if let Some(chosen) = &chosen {
                w.patch(Table::ApiKeys, str_of(&key, "_id"), fields(json!({ "perms": chosen })))?;
                set_connection_grant(w, existing, chosen)?;
            }
            return Ok((str_of(&key, "_id").to_owned(), name.to_owned()));
        }
        before = key.get("perms").cloned();
    }
    // `chosen ?? before ?? ALL_EDIT`
    let perms = chosen.or(before.filter(|p| !p.is_null())).unwrap_or_else(|| json!(Perms::ALL_EDIT));
    // The key's secret is never shown or kept: only this connection's tokens reach it.
    let secret = new_secret("atlas_");
    let key_id = w.insert(
        Table::ApiKeys,
        fields(json!({
            "workspaceId": me.get("workspaceId"),
            "label": name,
            "tokenHash": sha256(&secret),
            "hint": &secret[secret.len() - 4..],
            "perms": perms,
            "createdBy": me.get("_id"),
            "revoked": false,
            "invited": true,
        })),
    )?;
    if let Some(existing) = &existing {
        // `{ ...existing.agent!, keyId }`
        let mut agent = existing.get("agent").and_then(Value::as_object).cloned().unwrap_or_default();
        agent.insert("keyId".into(), json!(key_id));
        w.patch(Table::Members, str_of(existing, "_id"), fields(json!({ "agent": agent })))?;
        set_connection_grant(w, existing, &perms)?;
    }
    Ok((key_id, name.to_owned()))
}

#[cfg(test)]
mod tests;
