//! What a connection run by KRNL Cloud's control plane has in this core's one workspace (docs/spaces.md).
//!
//! The control plane says who is asking and through which AI, in a signed statement
//! (hosted/provisioning/spaces.rs). What they may do is decided here, from this core's own rows, as for any
//! other connection.

use super::*;

/// The AI a statement names.
#[derive(Clone)]
pub(crate) struct Ai {
    pub id: String,
    /// Goes up when the person turns this space on again for it.
    pub turn: i64,
    pub client: String,
    pub name: String,
    pub scope: &'static str,
    /// What was stricter than usual where the connection was first made.
    pub settings: Option<Value>,
}

/// Whether the control plane runs this connection. It has no tokens here.
pub(crate) fn from_cloud(grant: &Doc) -> bool {
    grant.contains_key("cloudId")
}

pub(crate) fn gone() -> AppError {
    AppError::app("gone", "This person is not in that space.")
}

pub(crate) fn ended() -> AppError {
    AppError::app("off", "This AI is turned off in that space.")
}

/// The workspace as the person of `ctx` has it, while they are in it. A statement made before their access
/// last changed is worth nothing.
pub(crate) fn mine(ctx: &Ctx, r: &Read, workspace: uuid::Uuid, revision: i64) -> AppResult<Mine> {
    let text = |sql: &str, key: &str| -> anyhow::Result<Option<String>> {
        use krnl_store::rusqlite::OptionalExtension;
        Ok(r.conn().query_row(sql, [key], |row| row.get(0)).optional()?)
    };
    let sql = "SELECT value FROM meta WHERE key = ?1";
    let row = text(sql, crate::hosted::provisioning::WORKSPACE_ROW)?.ok_or_else(gone)?;
    let user = ctx.user(r)?.ok_or_else(gone)?;
    let found = of_person(r, str_of(&user, "_id"), "")?.into_iter().find(|m| m.space.id == row).ok_or_else(gone)?;
    if str_of(&found.member, "role") != "owner" {
        let subject = ctx.identity.token_identifier.strip_prefix("workos|").unwrap_or_default();
        let known = text(sql, &format!("cloud_person_{workspace}_{subject}"))?.and_then(|n| n.parse::<i64>().ok());
        if known.is_some_and(|known| known > revision) {
            return Err(gone());
        }
    }
    Ok(found)
}

/// The rows of one such connection, newest first.
fn rows(r: &Read, user_id: &str, ai: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::McpGrants, "by_userId")?.eq("userId", user_id);
    let of_ai = |g: &Doc| g.get("cloudId").and_then(Value::as_str) == Some(ai);
    Ok(take(r.walk(&range, Order::Desc, None)?, usize::MAX, of_ai))
}

fn number(row: &Doc, key: &str) -> i64 {
    row.get(key).and_then(Value::as_i64).unwrap_or_default()
}

fn over(row: &Doc) -> bool {
    row.contains_key("revokedAt") || truthy(row.get("offAt"))
}

/// The connection's place here when nothing about it has changed since the last call.
pub(crate) fn enter(r: &Read, mine: &Mine, ai: &Ai) -> AppResult<Option<Entry>> {
    let same = |g: &Doc| {
        !over(g)
            && g.get("memberId") == mine.member.get("_id")
            && number(g, "cloudTurn") == ai.turn
            && str_of(g, "scope") == ai.scope
    };
    let row = rows(r, str_of(&mine.member, "userId"), &ai.id)?.into_iter().find(same);
    Ok(row.map(|row| entry(row, mine.member.clone())))
}

/// Its place here at its first call, or after a change. One that ended here comes back only for a newer turn,
/// or for a person let in again, never for a statement from before.
pub(crate) fn enter_first(w: &Write, mine: &Mine, ai: &Ai, revision: i64, resource: &str) -> AppResult<Entry> {
    let rows = rows(w, str_of(&mine.member, "userId"), &ai.id)?;
    let newest = |key: &str| rows.iter().map(|g| number(g, key)).max();
    if newest("cloudTurn").is_some_and(|turn| ai.turn < turn) {
        return Err(ended());
    }
    if let Some(row) = rows.iter().find(|g| !over(g) && g.get("memberId") == mine.member.get("_id")) {
        let id = str_of(row, "_id");
        w.patch(Table::McpGrants, id, fields(json!({ "cloudTurn": ai.turn, "scope": ai.scope })))?;
        let row = w.get(Table::McpGrants, id)?.ok_or_else(ended)?;
        return Ok(entry(row, mine.member.clone()));
    }
    let again = newest("cloudTurn").is_none_or(|turn| ai.turn > turn)
        || newest("cloudRevision").is_none_or(|known| revision > known);
    if !again {
        return Err(ended());
    }
    Ok(entry(add(w, mine, ai, revision, resource)?, mine.member.clone()))
}

fn add(w: &Write, mine: &Mine, ai: &Ai, revision: i64, resource: &str) -> AppResult<Doc> {
    if mcp_oauth::client_for(w, &ai.client)?.is_none() {
        let named = json!({ "clientId": ai.client, "name": ai.name, "redirectUris": [], "createdAt": now_ms() });
        w.insert(Table::McpClients, fields(named))?;
    }
    let mut row = fields(json!({
        "clientId": ai.client, "userId": mine.member["userId"], "scope": ai.scope, "resource": resource,
        "memberId": mine.member["_id"], "workspaceId": mine.space.id, "createdAt": now_ms(),
        "cloudId": ai.id, "cloudTurn": ai.turn, "cloudRevision": revision,
    }));
    // The core takes the stricter of each setting and its usual one, so a statement cannot loosen any.
    let start = match mcp_oauth::last_permissions(w, &row)? {
        Some(kept) => Some(kept),
        None => Permissions::stored(ai.settings.as_ref()).elsewhere(),
    };
    if let Some(start) = start {
        row.insert("permissions".into(), start);
    }
    let made = w.insert(Table::McpGrants, row)?;
    w.get(Table::McpGrants, &made)?.ok_or_else(|| AppError::Internal(anyhow::anyhow!("a new grant is missing")))
}

/// The row whose settings the person sees and changes for one AI here, on or off. Made if it was never here.
pub(crate) fn settings_row(w: &Write, mine: &Mine, ai: &Ai, revision: i64, resource: &str) -> AppResult<String> {
    let rows = rows(w, str_of(&mine.member, "userId"), &ai.id)?;
    let kept =
        rows.iter().find(|g| !g.contains_key("revokedAt") && g.get("memberId") == mine.member.get("_id")).cloned();
    let row = match kept {
        Some(row) => row,
        None => add(w, mine, ai, revision, resource)?,
    };
    Ok(str_of(&row, "_id").to_owned())
}

/// The person turned the AI off here, or ended it. What it still asked for ends too.
pub(crate) fn end(ctx: &Ctx, w: &Write, ai: &str, turn_ended: i64) -> AppResult<()> {
    let Some(user) = ctx.user(w)? else { return Ok(()) };
    for row in rows(w, str_of(&user, "_id"), ai)? {
        if !over(&row) && number(&row, "cloudTurn") <= turn_ended {
            turn(w, &row, false)?;
        }
    }
    Ok(())
}

/* -------------------------------------------------------------------- move */

/// How long a connection cannot refresh here while the control plane takes it over. If that stops half way, it
/// goes on here as before.
const MOVING: f64 = 60_000.0;

pub(crate) fn moving(grant: &Doc, now: f64) -> bool {
    grant.get("movingUntil").and_then(Value::as_f64).is_some_and(|until| now < until)
}

/// Which connection it is, for the page that asks its person.
pub(crate) fn look(ctx: &Ctx, r: &Read, mine: &Mine, grant_id: &str) -> AppResult<Value> {
    let grant = own_grant(ctx, r, mine, grant_id)?;
    let client = mcp_oauth::client_for(r, str_of(&grant, "clientId"))?.ok_or_else(not_yours)?;
    Ok(json!({ "name": client["name"], "redirectUris": client["redirectUris"], "moved": from_cloud(&grant) }))
}

/// "Use it in all my spaces" on KRNL Cloud: everything the control plane needs to answer this connection's
/// tokens from now on. Only hashes leave this core.
pub(crate) fn hand_over(ctx: &Ctx, w: &Write, mine: &Mine, grant_id: &str) -> AppResult<Value> {
    let grant = own_grant(ctx, w, mine, grant_id)?;
    if let Some(cloud) = grant.get("cloudId") {
        return Ok(json!({ "cloudId": cloud }));
    }
    let client = mcp_oauth::client_for(w, str_of(&grant, "clientId"))?.ok_or_else(not_yours)?;
    let range = Index::get(Table::McpTokens, "by_grantId")?.eq("grantId", grant_id);
    let live = |t: &Doc| !t.contains_key("revokedAt") && t["expiresAt"].as_f64().is_some_and(|at| at > now_ms());
    let tokens: Vec<Value> = take(w.walk(&range, Order::Asc, None)?, usize::MAX, live)
        .iter()
        .map(|t| {
            let at = |key: &str| t.get(key).and_then(Value::as_f64).map(|ms| (ms / 1000.0) as i64);
            json!({ "hash": t["tokenHash"], "kind": t["kind"], "expiresAt": at("expiresAt"), "usedAt": at("usedAt") })
        })
        .collect();
    w.patch(Table::McpGrants, grant_id, fields(json!({ "movingUntil": now_ms() + MOVING })))?;
    Ok(json!({
        "clientId": client["clientId"], "name": client["name"], "redirectUris": client["redirectUris"],
        "scope": grant["scope"], "resource": grant["resource"], "tokens": tokens,
        "settings": permissions::stored(&grant).elsewhere(),
    }))
}

/// The control plane answers for the connection now. What it may do here stays as it was.
pub(crate) fn handed_over(
    ctx: &Ctx,
    w: &Write,
    mine: &Mine,
    grant_id: &str,
    ai: &Ai,
    revision: i64,
) -> AppResult<Value> {
    let grant = own_grant(ctx, w, mine, grant_id)?;
    if !from_cloud(&grant) {
        for table in [Table::McpTokens, Table::McpCodes] {
            let range = Index::get(table, "by_grantId")?.eq("grantId", grant_id);
            for row in take(w.walk(&range, Order::Asc, None)?, usize::MAX, |_| true) {
                w.delete(table, str_of(&row, "_id"))?;
            }
        }
        let now = json!({ "cloudId": ai.id, "cloudTurn": ai.turn, "cloudRevision": revision, "movingUntil": null });
        w.patch(Table::McpGrants, grant_id, fields(now))?;
    }
    Ok(Value::Null)
}

/// The person's own live connection to this workspace. An agent is a member here, so it stays here.
fn own_grant(ctx: &Ctx, r: &Read, mine: &Mine, grant_id: &str) -> AppResult<Doc> {
    id_arg(grant_id, Table::McpGrants, "grantId")?;
    let user = require_user(ctx, r)?;
    let grant = r.get(Table::McpGrants, grant_id)?.filter(|g| {
        mcp_oauth::mine(ctx, &user, g)
            && !over(g)
            && !covers_all(g)
            && !is_part(g)
            && !truthy(g.get("agentKeyId"))
            && g.get("workspaceId") == Some(&json!(mine.space.id))
    });
    grant.ok_or_else(not_yours)
}
