//! The sign-in of a person's AIs: clients, codes and tokens. The rules are the core's own (krnl-api
//! functions/mcp_oauth/rules.rs). Only the SHA-256 of a secret is kept.
use super::*;

const DAY: i64 = 86_400;

fn seconds(life: Duration) -> i64 {
    life.as_secs() as i64
}

fn refused(error: &str) -> Value {
    json!({ "error": error })
}

pub(super) fn register(conn: &Connection, args: &Value, at: i64) -> Result<Value> {
    let Some((name, redirects)) = rules::client_metadata(args) else {
        return Ok(refused("invalid_client_metadata"));
    };
    conn.execute(
        "DELETE FROM ai_clients WHERE created_at <= ?1 AND NOT EXISTS
            (SELECT 1 FROM ai_connections WHERE client = ai_clients.id)",
        [at - seconds(rules::CLIENT_LIFE)],
    )?;
    let id = rules::new_secret(rules::CLIENT);
    conn.execute(
        "INSERT INTO ai_clients (id, name, redirects, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, serde_json::to_string(&redirects)?, at],
    )?;
    Ok(rules::registered(&id, &name, &redirects, at))
}

pub(super) struct Client {
    pub name: String,
    pub redirects: Vec<String>,
}

/// A client that may still be approved.
pub(super) fn client(conn: &Connection, id: &str, at: i64) -> Result<Option<Client>> {
    let row = conn
        .query_row(
            "SELECT name, redirects FROM ai_clients WHERE id = ?1 AND (created_at > ?2 OR EXISTS
                (SELECT 1 FROM ai_connections WHERE client = ai_clients.id))",
            params![id, at - seconds(rules::CLIENT_LIFE)],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    row.map(|(name, redirects)| Ok(Client { name, redirects: serde_json::from_str(&redirects)? })).transpose()
}

/// What a person agreed to on the consent page.
pub(super) struct Agreed {
    pub account: String,
    pub client: String,
    pub write: bool,
    pub resource: String,
    pub challenge: String,
    pub redirect: String,
}

/// Make the connection and its code. It covers every space the person has, and those they join later.
pub(super) fn agree(conn: &mut Connection, agreed: &Agreed, at: i64) -> Result<String> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    clear(&tx, at)?;
    let (id, code) = (Uuid::new_v4().to_string(), rules::new_secret(rules::CODE));
    tx.execute(
        "INSERT INTO ai_connections (id, account, client, write, resource, ready_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
        params![id, agreed.account, agreed.client, agreed.write, agreed.resource, at],
    )?;
    tx.execute(
        "INSERT INTO ai_tokens (digest, connection, kind, expires_at, challenge, redirect)
         VALUES (?1, ?2, 'code', ?3, ?4, ?5)",
        params![digest(&code), id, at + seconds(rules::CODE_LIFE), agreed.challenge, agreed.redirect],
    )?;
    db::audit(&tx, &agreed.account, None, "ai.connected", at)?;
    tx.commit()?;
    Ok(code)
}

/// Remove what has run out, and connections whose code nobody ever collected.
fn clear(conn: &Connection, at: i64) -> Result<()> {
    conn.execute("DELETE FROM ai_tokens WHERE expires_at <= ?1", [at - DAY])?;
    conn.execute(
        "DELETE FROM ai_connections WHERE created_at <= ?1 AND used_at IS NULL AND moved_from IS NULL
            AND NOT EXISTS (SELECT 1 FROM ai_tokens WHERE connection = ai_connections.id)
            AND NOT EXISTS (SELECT 1 FROM ai_spaces WHERE connection = ai_connections.id)",
        [at - DAY],
    )?;
    Ok(())
}

struct Secret {
    connection: String,
    kind: String,
    expires_at: i64,
    used: bool,
    challenge: Option<String>,
    redirect: Option<String>,
    client: String,
    account: String,
    write: bool,
    resource: String,
    ready: bool,
    ended: bool,
}

fn secret(conn: &Connection, secret: &str) -> Result<Option<Secret>> {
    Ok(conn
        .query_row(
            "SELECT t.connection, t.kind, t.expires_at, t.used_at IS NOT NULL, t.challenge, t.redirect,
                    a.client, a.account, a.write, a.resource, a.ready_at IS NOT NULL, a.ended_at IS NOT NULL
               FROM ai_tokens t JOIN ai_connections a ON a.id = t.connection WHERE t.digest = ?1",
            [digest(secret)],
            |r| {
                Ok(Secret {
                    connection: r.get(0)?,
                    kind: r.get(1)?,
                    expires_at: r.get(2)?,
                    used: r.get(3)?,
                    challenge: r.get(4)?,
                    redirect: r.get(5)?,
                    client: r.get(6)?,
                    account: r.get(7)?,
                    write: r.get(8)?,
                    resource: r.get(9)?,
                    ready: r.get(10)?,
                    ended: r.get(11)?,
                })
            },
        )
        .optional()?)
}

/// Whether this control plane answers for a token, wherever it is shown. None: it is nothing of ours. False:
/// its connection is still on its way here from a core.
pub(super) fn ours(conn: &Connection, token: &str) -> Result<Option<bool>> {
    Ok(secret(conn, token)?.map(|s| s.ready))
}

/// The connection of a live access token at `resource`.
pub(super) struct Caller {
    pub connection: String,
    pub client: String,
    pub write: bool,
    pub settings: Option<Value>,
}

pub(super) fn caller(conn: &Connection, token: &str, resource: &str, at: i64) -> Result<Option<Caller>> {
    if !rules::is_secret(token, rules::ACCESS) {
        return Ok(None);
    }
    let live = |s: &Secret| s.kind == "access" && s.expires_at > at && s.ready && !s.ended && s.resource == resource;
    let Some(s) = secret(conn, token)?.filter(live) else { return Ok(None) };
    // Once a minute is close enough for "last used", and most calls then write nothing.
    let settings: Option<String> =
        conn.query_row("SELECT settings FROM ai_connections WHERE id = ?1", [&s.connection], |r| r.get(0))?;
    conn.execute(
        "UPDATE ai_connections SET used_at = ?2 WHERE id = ?1 AND (used_at IS NULL OR used_at <= ?2 - 60)",
        params![s.connection, at],
    )?;
    Ok(Some(Caller {
        connection: s.connection,
        client: s.client,
        write: s.write,
        settings: settings.map(|s| serde_json::from_str(&s)).transpose()?,
    }))
}

/// The answer to a token request, and the connection it ended, if a secret came a second time.
pub(super) fn exchange(
    conn: &mut Connection,
    args: &Map<String, Value>,
    resource: &str,
    at: i64,
) -> Result<(Value, Option<String>)> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let done = exchanged(&tx, args, resource, at)?;
    tx.commit()?;
    Ok(done)
}

fn exchanged(conn: &Connection, args: &Map<String, Value>, resource: &str, at: i64) -> Result<(Value, Option<String>)> {
    let no = |error| Ok((refused(error), None));
    let text = |key| rules::text(args, key);
    let (kind, given) = match text("grant_type") {
        "authorization_code" => ("code", text("code")),
        "refresh_token" => ("refresh", text("refresh_token")),
        _ => return no("unsupported_grant_type"),
    };
    let prefix = if kind == "code" { rules::CODE } else { rules::REFRESH };
    if !rules::is_secret(given, prefix) || !rules::same_resource(Some(text("resource")), resource) {
        return no("invalid_grant");
    }
    let Some(s) = secret(conn, given)?.filter(|s| {
        s.kind == kind && s.expires_at > at && !s.ended && s.client == text("client_id") && s.resource == resource
    }) else {
        return no("invalid_grant");
    };
    if kind == "code" {
        let verifier = text("code_verifier");
        let proved = rules::is_verifier(verifier) && s.challenge == Some(rules::challenge_of(verifier));
        if !proved || s.redirect.as_deref() != args.get("redirect_uri").and_then(Value::as_str) {
            return no("invalid_grant");
        }
    }
    // Used twice: one of the two has it who should not. All of the connection ends.
    if s.used {
        end(conn, &s.account, &s.connection, "ai.replayed", at)?;
        return Ok((refused("invalid_grant"), Some(s.connection)));
    }
    let scope = if s.write { "write" } else { "read" };
    if !rules::same_scope(args, scope) {
        return no("invalid_scope");
    }
    if !s.ready {
        return no("temporarily_unavailable");
    }
    conn.execute("UPDATE ai_tokens SET used_at = ?2 WHERE digest = ?1", params![digest(given), at])?;
    let (access, refresh) = (rules::new_secret(rules::ACCESS), rules::new_secret(rules::REFRESH));
    for (secret, kind, life) in [(&access, "access", rules::ACCESS_LIFE), (&refresh, "refresh", rules::REFRESH_LIFE)] {
        conn.execute(
            "INSERT INTO ai_tokens (digest, connection, kind, expires_at) VALUES (?1, ?2, ?3, ?4)",
            params![digest(secret), s.connection, kind, at + seconds(life)],
        )?;
    }
    Ok((rules::issued(&access, &refresh, scope), None))
}

/// End a person's connection everywhere. Its cores hear of it next (settle.rs).
pub(super) fn end(conn: &Connection, account: &str, connection: &str, why: &str, at: i64) -> Result<bool> {
    let ended = conn.execute(
        "UPDATE ai_connections SET ended_at = ?3 WHERE id = ?1 AND account = ?2 AND ended_at IS NULL",
        params![connection, account, at],
    )? == 1;
    if ended {
        db::audit(conn, account, None, why, at)?;
    }
    Ok(ended)
}
