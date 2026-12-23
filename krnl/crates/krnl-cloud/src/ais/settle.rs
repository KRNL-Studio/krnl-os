//! Telling the cores what a person changed about an AI, and finishing a move that stopped half way. The control
//! plane has already stopped passing calls on, so a core that hears late lets nothing through.
use super::core::{ask, Refusal};
use super::places::{stated, Way};
use super::*;
use krnl_api::hosted::provisioning::END_PATH;

const EVERY: Duration = Duration::from_secs(15);
const WAIT: Duration = Duration::from_secs(10);
const AT_ONCE: usize = 8;

pub(crate) fn start(state: &Arc<Dashboard>) {
    if state.provisioning.is_none() {
        return;
    }
    let weak = Arc::downgrade(state);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(EVERY);
        loop {
            tick.tick().await;
            let Some(state) = weak.upgrade() else { break };
            if settle(&state).await.is_err() {
                tracing::warn!("could not read the changes to people's AIs");
            }
        }
    });
}

/// A connection ended everywhere. Its calls stop now, and its cores hear of it.
pub(super) fn ended(state: &Arc<Dashboard>, connection: String) {
    state.gateway.disconnect_everywhere(&line_of(&connection));
    soon(state, connection);
}

/// Tell the cores of one connection without waiting for the next round.
pub(super) fn soon(state: &Arc<Dashboard>, connection: String) {
    let state = state.clone();
    tokio::spawn(async move {
        if tell(&state, Some(connection)).await.is_err() {
            tracing::warn!("could not read the changes to an AI");
        }
    });
}

pub(crate) async fn settle(state: &Arc<Dashboard>) -> Result<()> {
    for (connection, account) in state.db.run(|conn| moving::unfinished(conn, now())).await? {
        if moving::finish(state, &account, &connection, false).await.is_err() {
            tracing::warn!("an AI's move to all spaces is not finished yet");
        }
    }
    tell(state, None).await
}

/// Someone who has left has no way in, but their AI's row in the core still ends.
fn ending(conn: &Connection, state: &Dashboard, connection: &str, workspace: &str) -> Result<Option<(Way, i64)>> {
    let Some(target) = gateway::routed(conn, workspace)? else { return Ok(None) };
    let sql = "SELECT a.account, p.workos_subject FROM ai_connections a JOIN accounts p ON p.id = a.account
                WHERE a.id = ?1";
    let (account, subject): (String, String) = conn.query_row(sql, [connection], |r| Ok((r.get(0)?, r.get(1)?)))?;
    let Some((about, _)) = stated(conn, connection, &account, workspace, true)? else { return Ok(None) };
    let turn = about.turn;
    let using = state.provisioning.as_ref().map(|w| w.power.enter(conn, workspace)).transpose()?;
    let way = Way {
        subject,
        revision: people::revision(conn, workspace, &account, now())?.unwrap_or_default(),
        ai: None,
        about: Some(about),
        guard: state.gateway.track(&target.id, target.generation),
        using,
        target,
    };
    Ok(Some((way, turn)))
}

async fn tell(state: &Arc<Dashboard>, connection: Option<String>) -> Result<()> {
    let due: Vec<(String, String)> = state
        .db
        .run(move |conn| {
            // One that cannot be told now must not keep the others waiting, so take any of them.
            let mut stmt = conn.prepare(
                "SELECT s.connection, s.workspace FROM ai_spaces s
                   JOIN ai_connections a ON a.id = s.connection
                   JOIN workspaces w ON w.id = s.workspace JOIN resources r ON r.workspace_id = w.id
                  WHERE s.told < s.turn AND (s.off_at IS NOT NULL OR a.ended_at IS NOT NULL)
                    AND r.sleep_step IS NULL AND w.access_state = 'active' AND (?1 IS NULL OR s.connection = ?1)
                  ORDER BY random() LIMIT 40",
            )?;
            let rows = stmt.query_map([connection], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
        })
        .await?;
    let mut tasks = tokio::task::JoinSet::new();
    for (connection, workspace) in due {
        if tasks.len() >= AT_ONCE {
            tasks.join_next().await;
        }
        let state = state.clone();
        tasks.spawn(async move { tell_one(&state, connection, workspace).await });
    }
    while tasks.join_next().await.is_some() {}
    Ok(())
}

async fn tell_one(state: &Arc<Dashboard>, connection: String, workspace: String) {
    let (inner, ids) = (state.clone(), (connection.clone(), workspace.clone()));
    let found = state.db.run(move |conn| ending(conn, &inner, &ids.0, &ids.1)).await;
    let Ok(Some((mut way, turn))) = found else { return };
    let asleep = way.asleep();
    // Nobody is using the space because of this.
    if let Some(using) = way.using.take() {
        using.ignore();
    }
    if asleep {
        return;
    }
    let heard = match ask(state, &way, END_PATH, &json!({}), WAIT).await {
        Ok(reply) => reply.error.is_none(),
        // A core from before this never had the row.
        Err(Shut::Update) => true,
        Err(_) => false,
    };
    if !heard {
        return;
    }
    let kept = state.db.run(move |conn| {
        let sql = "UPDATE ai_spaces SET told = ?3 WHERE connection = ?1 AND workspace = ?2 AND told < ?3";
        Ok(conn.execute(sql, params![connection, workspace, turn])?)
    });
    if kept.await.is_err() {
        tracing::warn!("could not keep that a workspace knows an AI is off");
    }
}

/// Whether a core refused in words, which no second try changes.
pub(super) fn said_no(error: &Option<Refusal>) -> bool {
    matches!(error, Some(Refusal::Said { .. }))
}
