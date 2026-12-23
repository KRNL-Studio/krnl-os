//! What the app in one space may ask about the person's others. These paths are answered on each workspace's own
//! address, for the person signed in there.
use super::core::{ask, enter, keep_name, Refusal};
use super::places::{places, By, Place};
use super::*;
use krnl_api::hosted::provisioning::RPC_PATH;

const SPACES: &str = "/api/spaces";
const AIS: &str = "/api/spaces/ais";
/// The Inbox shows the spaces that answer, and says which one is slow.
const READ: Duration = Duration::from_secs(5);
/// An answer to an approval may run what was approved.
const WRITE: Duration = Duration::from_secs(60);
const MAX_BODY: usize = 256 * 1024;

pub(crate) fn is_path(path: &str) -> bool {
    path == SPACES || path == AIS || rpc_of(path).is_some()
}

fn rpc_of(path: &str) -> Option<&str> {
    let id = path.strip_prefix(SPACES)?.strip_prefix('/')?.strip_suffix("/rpc")?;
    (id.len() == 36 && Uuid::parse_str(id).is_ok()).then_some(id)
}

/// `account` has just been matched to its session at `target`.
pub(crate) async fn handle(
    state: &Arc<Dashboard>,
    target: &Target,
    account: String,
    host: &str,
    req: Request,
) -> Response {
    let result = answered(state, target, account, host, req).await;
    let mut response = result.unwrap_or_else(|status| (status, Json(json!({ "error": "refused" }))).into_response());
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn answered(
    state: &Arc<Dashboard>,
    target: &Target,
    account: String,
    host: &str,
    req: Request,
) -> HttpResult<Response> {
    let path = req.uri().path().to_owned();
    if req.method() == Method::GET {
        return match path.as_str() {
            SPACES => spaces(state, target, account).await,
            AIS => ais(state, target, account).await,
            _ => Err(StatusCode::METHOD_NOT_ALLOWED),
        };
    }
    if req.method() != Method::POST {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    // A page elsewhere can send neither: its Origin is its own, and it cannot add an Authorization header or a
    // JSON type without asking first, which is refused.
    let headers = req.headers();
    let own = gateway::one(headers, "origin") == Some(format!("https://{host}").as_str());
    let json = gateway::one(headers, "content-type").is_some_and(|t| t.split(';').next() == Some("application/json"));
    if !json || !(own || headers.contains_key(header::AUTHORIZATION)) {
        return Err(StatusCode::FORBIDDEN);
    }
    let body = axum::body::to_bytes(req.into_body(), MAX_BODY).await.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    let bad = |_| StatusCode::BAD_REQUEST;
    match rpc_of(&path) {
        Some(space) => rpc(state, account, space, serde_json::from_slice(&body).map_err(bad)?).await,
        None if path == AIS => change(state, target, account, serde_json::from_slice(&body).map_err(bad)?).await,
        None => Err(StatusCode::METHOD_NOT_ALLOWED),
    }
}

/* ------------------------------------------------------------------ spaces */

fn space_row(place: &Place, here: &str) -> Value {
    let count = place.count.filter(|_| place.state == "asleep");
    json!({
        "id": place.space.id,
        "name": place.space.name,
        "kind": match place.space.kind {
            SpaceKind::Personal => "personal",
            SpaceKind::Team => "team",
            SpaceKind::Shared => "shared",
        },
        "role": place.role,
        "address": place.space.address,
        "state": place.state,
        "here": place.space.id == here,
        "count": count.map(|(unread, waiting, at)| json!({ "unread": unread, "waiting": waiting, "at": at })),
    })
}

async fn spaces(state: &Arc<Dashboard>, target: &Target, account: String) -> HttpResult<Response> {
    let base = state.gateway.base_domain().to_owned();
    let found = db_result(state.db.run(move |conn| places(conn, &base, &account, None, now())).await)?;
    let rows: Vec<Value> = found.iter().map(|p| space_row(p, &target.id)).collect();
    Ok(Json(json!({ "spaces": rows })).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Asked {
    calls: Vec<Value>,
    /// The person's AI that `$ai` stands for.
    about: Option<String>,
}

async fn rpc(state: &Arc<Dashboard>, account: String, space: &str, asked: Asked) -> HttpResult<Response> {
    // Looking never wakes a space, and never keeps one awake.
    let acts = asked.calls.iter().any(|call| call["kind"] != "query");
    let wait = if acts { WRITE } else { READ };
    let ran = async {
        let way = enter(state, &account, space, By::Person { about: asked.about }, acts).await?;
        ask(state, &way, RPC_PATH, &json!({ "calls": asked.calls }), wait).await
    };
    let reply = match ran.await {
        Ok(reply) => reply,
        Err(shut) => return Ok(Json(json!({ "state": shut.key(), "sent": shut == Shut::Slow(true) })).into_response()),
    };
    keep_name(state, space, "", &reply).await;
    match reply.error {
        None => Ok(Json(json!({ "state": "ready", "results": reply.value, "closed": reply.closed })).into_response()),
        Some(Refusal::Plain(_)) => Err(StatusCode::FORBIDDEN),
        Some(Refusal::Said { .. }) => Ok(Json(json!({ "state": Shut::Gone.key(), "sent": false })).into_response()),
    }
}

/* --------------------------------------------------------------- their AIs */

fn listed(conn: &Connection, account: &str) -> Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT a.id, c.name, c.id, c.redirects, a.write, a.created_at, a.used_at,
                (SELECT json_group_array(workspace) FROM ai_spaces WHERE connection = a.id AND off_at IS NOT NULL),
                a.ended_at IS NOT NULL
           FROM ai_connections a JOIN ai_clients c ON c.id = a.client
          WHERE a.account = ?1 AND a.ready_at IS NOT NULL
            AND (a.used_at IS NOT NULL OR a.moved_from IS NOT NULL
                 OR EXISTS (SELECT 1 FROM ai_tokens WHERE connection = a.id AND kind = 'refresh'))
          ORDER BY a.ended_at IS NOT NULL, a.created_at DESC, a.id
          LIMIT 200",
    )?;
    let rows = stmt.query_map([account], |r| {
        let (redirects, off): (String, String) = (r.get(3)?, r.get(7)?);
        let redirects: Vec<String> = serde_json::from_str(&redirects).unwrap_or_default();
        let to = redirects.first().map(String::as_str).unwrap_or_default();
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "name": r.get::<_, String>(1)?,
            "clientId": r.get::<_, String>(2)?,
            "verifiedAs": rules::verified_app(to),
            "host": Url::parse(to).ok().and_then(|url| url.host_str().map(str::to_owned)),
            "scope": if r.get(4)? { "write" } else { "read" },
            "createdAt": r.get::<_, i64>(5)?,
            "usedAt": r.get::<_, Option<i64>>(6)?,
            "off": serde_json::from_str::<Value>(&off).unwrap_or_default(),
            "ended": r.get::<_, bool>(8)?,
        }))
    })?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

async fn ais(state: &Arc<Dashboard>, target: &Target, account: String) -> HttpResult<Response> {
    let ais = db_result(state.db.run(move |conn| listed(conn, &account)).await)?;
    // Where the person says yes to more spaces for a connection of this one (widen.rs).
    let widen = format!("{}/connect/mcp?space={}", state.origin, target.id);
    let address = format!("{}/api/mcp", state.origin);
    Ok(Json(json!({ "address": address, "widen": widen, "here": target.id, "ais": ais })).into_response())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
enum Change {
    Switch { ai: String, space: String, on: bool },
    End { ai: String },
}

/// Turn one AI on or off in one space. The lock that this holds is the one each call looks its way in up under.
fn switch(conn: &mut Connection, account: &str, ai: &str, space: &str, on: bool, at: i64) -> Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let sql = "SELECT EXISTS (SELECT 1 FROM ai_connections WHERE id = ?1 AND account = ?2 AND ended_at IS NULL)";
    let theirs: bool = tx.query_row(sql, [ai, account], |r| r.get(0))?;
    // One they have left can still be off for when they come back, but only one they are in can be switched.
    if !theirs || people::revision(&tx, space, account, at)?.is_none() {
        return Ok(false);
    }
    tx.execute("INSERT INTO ai_spaces (connection, workspace) VALUES (?1, ?2) ON CONFLICT DO NOTHING", [ai, space])?;
    let sql = if on {
        "UPDATE ai_spaces SET off_at = NULL, turn = turn + 1 WHERE connection = ?1 AND workspace = ?2
            AND off_at IS NOT NULL AND ?3 IS NOT NULL"
    } else {
        "UPDATE ai_spaces SET off_at = ?3 WHERE connection = ?1 AND workspace = ?2 AND off_at IS NULL"
    };
    if tx.execute(sql, params![ai, space, at])? == 1 {
        db::audit(&tx, account, Some(space), if on { "ai.on" } else { "ai.off" }, at)?;
    }
    tx.commit()?;
    Ok(true)
}

async fn change(state: &Arc<Dashboard>, target: &Target, account: String, change: Change) -> HttpResult<Response> {
    let (inner, whose) = (state.clone(), account.clone());
    let (done, ai) = match change {
        Change::Switch { ai, space, on } => {
            let id = ai.clone();
            let done = state.db.run(move |conn| {
                let done = switch(conn, &whose, &ai, &space, on, now())?;
                if done && !on {
                    inner.gateway.disconnect_person(&space, &line_of(&ai));
                }
                Ok(done)
            });
            (db_result(done.await)?, id)
        }
        Change::End { ai } => {
            let id = ai.clone();
            let done = state.db.run(move |conn| {
                let done = oauth::end(conn, &whose, &ai, "ai.disconnected", now())?;
                if done {
                    inner.gateway.disconnect_everywhere(&line_of(&ai));
                }
                Ok(done)
            });
            (db_result(done.await)?, id)
        }
    };
    if !done {
        return Err(StatusCode::NOT_FOUND);
    }
    settle::soon(state, ai);
    ais(state, target, account).await
}
