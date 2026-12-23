//! "Use it in all my spaces": a connection made at one workspace is answered here from then on. Its tokens and
//! its address stay the same, so nobody signs in again. Three steps, each safe to repeat: the core reads it out
//! and lets nobody refresh it for a minute, this control plane keeps it, and the core lets go of it.
use super::core::{ask, enter};
use super::places::By;
use super::*;
use krnl_api::hosted::provisioning::{HandOver, HandStep, MOVE_PATH};

const WAIT: Duration = Duration::from_secs(10);
/// The core holds still for a minute (krnl-api functions/spaces/cloud.rs). What it read out is no use later.
const FRESH: i64 = 45;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Held {
    client_id: String,
    name: String,
    redirect_uris: Vec<String>,
    scope: String,
    resource: String,
    tokens: Vec<HeldToken>,
    settings: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeldToken {
    hash: String,
    kind: String,
    expires_at: i64,
    used_at: Option<i64>,
}

fn known(conn: &Connection, account: &str, workspace: &str, grant: &str) -> Result<Option<(String, bool)>> {
    let sql = "SELECT id, ready_at IS NOT NULL FROM ai_connections
                WHERE moved_from = ?1 AND moved_grant = ?2 AND account = ?3 AND ended_at IS NULL";
    Ok(conn.query_row(sql, [workspace, grant, account], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
}

/// Moves that a restart or a silent core left half way.
pub(super) fn unfinished(conn: &Connection, at: i64) -> Result<Vec<(String, String)>> {
    // One that is only just made has its own request still seeing to it.
    let sql = "SELECT id, account FROM ai_connections
                WHERE ready_at IS NULL AND ended_at IS NULL AND created_at <= ?1 LIMIT 20";
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([at - 15], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

fn keep(
    conn: &mut Connection,
    account: &str,
    workspace: &str,
    grant: &str,
    held: &Held,
    taken: i64,
    at: i64,
) -> Result<Option<String>> {
    if at - taken > FRESH || !matches!(held.scope.as_str(), "read" | "write") {
        return Ok(None);
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some((id, _)) = known(&tx, account, workspace, grant)? {
        return Ok(Some(id));
    }
    tx.execute(
        "INSERT INTO ai_clients (id, name, redirects, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING",
        params![held.client_id, held.name, serde_json::to_string(&held.redirect_uris)?, at],
    )?;
    let id = Uuid::new_v4().to_string();
    let settings = held.settings.as_ref().filter(|s| !s.is_null()).map(Value::to_string);
    tx.execute(
        "INSERT INTO ai_connections (id, account, client, write, resource, settings, moved_from, moved_grant,
             created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![id, account, held.client_id, held.scope == "write", held.resource, settings, workspace, grant, at],
    )?;
    tx.execute("INSERT INTO ai_spaces (connection, workspace) VALUES (?1, ?2)", [id.as_str(), workspace])?;
    for token in held.tokens.iter().filter(|t| matches!(t.kind.as_str(), "access" | "refresh")) {
        let mut digest = [0; 32];
        hex::decode_to_slice(&token.hash, &mut digest).context("a token's hash")?;
        tx.execute(
            "INSERT INTO ai_tokens (digest, connection, kind, expires_at, used_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![digest, id, token.kind, token.expires_at, token.used_at],
        )?;
    }
    db::audit(&tx, account, Some(workspace), "ai.everywhere", at)?;
    tx.commit()?;
    Ok(Some(id))
}

/// What its person is shown before they say yes.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Seen {
    pub name: String,
    pub redirect_uris: Vec<String>,
    /// It works in all their spaces already.
    pub moved: bool,
}

pub(super) async fn look(
    state: &Arc<Dashboard>,
    account: &str,
    workspace: &str,
    grant: &str,
) -> std::result::Result<Seen, Shut> {
    let way = enter(state, account, workspace, By::Person { about: None }, true).await?;
    let body = json!(HandOver { grant: grant.to_owned(), step: HandStep::Look });
    let reply = ask(state, &way, MOVE_PATH, &body, WAIT).await?;
    if settle::said_no(&reply.error) {
        return Err(Shut::Gone);
    }
    serde_json::from_value(reply.value).map_err(|_| Shut::Slow(false))
}

/// Move the person's connection `grant` of `workspace`. The core checks that it is theirs.
pub(super) async fn everywhere(
    state: &Arc<Dashboard>,
    account: &str,
    workspace: &str,
    grant: String,
) -> std::result::Result<(), Shut> {
    let keys = (account.to_owned(), workspace.to_owned(), grant.clone());
    let found = state.db.run(move |conn| known(conn, &keys.0, &keys.1, &keys.2)).await;
    let id = match found.map_err(|_| Shut::Slow(false))? {
        Some((_, true)) => return Ok(()),
        Some((id, false)) => id,
        None => {
            let taken = now();
            let way = enter(state, account, workspace, By::Person { about: None }, true).await?;
            let body = json!(HandOver { grant: grant.clone(), step: HandStep::Take });
            let reply = ask(state, &way, MOVE_PATH, &body, WAIT).await?;
            if settle::said_no(&reply.error) {
                return Err(Shut::Gone);
            }
            let held: Held = serde_json::from_value(reply.value).map_err(|_| Shut::Slow(false))?;
            let keys = (account.to_owned(), workspace.to_owned());
            let kept = state.db.run(move |conn| keep(conn, &keys.0, &keys.1, &grant, &held, taken, now())).await;
            kept.ok().flatten().ok_or(Shut::Slow(false))?
        }
    };
    finish(state, account, &id, true).await
}

/// Have the core let go of it, and only then answer for it. `wake`: a person is waiting for it.
pub(super) async fn finish(
    state: &Arc<Dashboard>,
    account: &str,
    connection: &str,
    wake: bool,
) -> std::result::Result<(), Shut> {
    let id = connection.to_owned();
    let sql = "SELECT moved_from, moved_grant FROM ai_connections WHERE id = ?1";
    let row = state.db.run(move |conn| Ok(conn.query_row(sql, [id], |r| Ok((r.get(0)?, r.get(1)?)))?)).await;
    let (workspace, grant): (String, String) = row.map_err(|_| Shut::Slow(false))?;
    let let_go = async {
        let way = enter(state, account, &workspace, By::Moving(connection.to_owned()), wake).await?;
        ask(state, &way, MOVE_PATH, &json!(HandOver { grant, step: HandStep::Done }), WAIT).await
    };
    // Gone: they left, or ended it there while it moved. It ends here too.
    let over = match let_go.await {
        Ok(reply) if reply.error.is_none() => false,
        Ok(reply) if settle::said_no(&reply.error) => true,
        Err(Shut::Gone) => true,
        Ok(_) => return Err(Shut::Slow(false)),
        Err(shut) => return Err(shut),
    };
    let (id, account) = (connection.to_owned(), account.to_owned());
    let kept = state.db.run(move |conn| {
        if over {
            oauth::end(conn, &account, &id, "ai.disconnected", now())?;
        }
        Ok(conn.execute("UPDATE ai_connections SET ready_at = ?2 WHERE id = ?1", params![id, now()])?)
    });
    kept.await.map_err(|_| Shut::Slow(false))?;
    if over {
        Err(Shut::Gone)
    } else {
        Ok(())
    }
}
