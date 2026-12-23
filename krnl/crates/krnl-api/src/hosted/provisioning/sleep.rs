//! KRNL Cloud asks this before it puts the machine of a trial to sleep (krnl-cloud `provisioning/sleep.rs`):
//! is anything still running, is everything in a verified backup, and when must it be awake again?
use super::*;

pub const SLEEP_PATH: &str = "/api/admin/prepare-sleep";
/// Work due this soon is not worth sleeping for.
const SOON_MS: f64 = 10.0 * 60_000.0;
/// Formulas that read the clock are worked out again every 15 minutes. Nobody sees them while it sleeps, and
/// waking brings them up to date.
const CAN_WAIT: &str = "databases:refreshTimeFormulas";

/// Leave to sleep: the verified backup that holds everything, and when the next scheduled job is due.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rest {
    pub reference: String,
    pub created_at: i64,
    pub wake_at: Option<i64>,
    /// What waits for each person, to show while it sleeps. None: not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<Vec<Waiting>>,
}

/// Two numbers for one person's Inbox. Someone with nothing waiting is left out.
#[derive(Clone, Deserialize, Serialize)]
pub struct Waiting {
    /// The person, as WorkOS knows them.
    pub sub: String,
    pub unread: i64,
    pub waiting: i64,
}

/// The reply is a short one. A workspace this big does not sleep.
const PEOPLE_MAX: usize = 30;

pub(super) fn waiting(app: &App) -> Result<Option<Vec<Waiting>>> {
    app.store.read(|r| {
        let row: String = r.conn().query_row("SELECT value FROM meta WHERE key = ?1", [WORKSPACE_ROW], |r| r.get(0))?;
        let mut people = r.conn().prepare(
            "SELECT u.doc ->> '$.tokenIdentifier' FROM members m JOIN users u ON u.id = m.doc ->> '$.userId'
              WHERE m.doc ->> '$.workspaceId' = ?1 AND m.doc ->> '$.kind' = 'human' AND m.doc ->> '$.removed' IS NOT 1",
        )?;
        let people = people.query_map([&row], |r| r.get::<_, Option<String>>(0))?.collect::<Result<Vec<_>, _>>()?;
        let mut out = vec![];
        for token in people.into_iter().flatten() {
            let Some(sub) = token.strip_prefix("workos|").map(str::to_owned) else { continue };
            let who = Identity { token_identifier: token, name: String::new(), email: String::new() };
            let (unread, waiting) = crate::functions::inbox::waiting_for(&Ctx::new(app, &who), r, &row)?;
            if unread + waiting > 0 {
                out.push(Waiting { sub, unread, waiting });
            }
        }
        Ok(Some(out).filter(|all| all.len() <= PEOPLE_MAX))
    })
}

/// When the next scheduled job is due, or what keeps this workspace awake. `own` counts the caller's own work.
fn next_job(app: &App, own: usize) -> Result<std::result::Result<Option<i64>, &'static str>> {
    if app.read_only() {
        return Ok(Err("the workspace is fenced"));
    }
    if app.scheduler.running() > 0 || app.shutdown.blocking() > own {
        return Ok(Err("a job is running"));
    }
    let (runs, next): (bool, Option<f64>) = app.store.read(|r| {
        Ok(r.conn().query_row(
            "SELECT EXISTS (SELECT 1 FROM runs WHERE doc ->> '$.status' IN ('queued', 'running')),
                    (SELECT min(doc ->> '$.scheduledTime') FROM _scheduled_functions
                      WHERE doc ->> '$.state.kind' = 'pending' AND doc ->> '$.name' <> ?1)",
            [CAN_WAIT],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })?;
    Ok(match next {
        _ if runs => Err("an agent run is queued or running"),
        Some(at) if at <= app.now_ms() + SOON_MS => Err("a scheduled job is due soon"),
        next => Ok(next.map(|at| (at / 1000.0) as i64)),
    })
}

pub(super) async fn prepare(State(app): State<Arc<App>>) -> Response {
    let answer = tokio::task::spawn_blocking(move || {
        if let Err(busy) = next_job(&app, 0)? {
            return Ok(Err(busy));
        }
        let _work = app.shutdown.blocking_work();
        let config = app.backups.get().context("sleep needs hosted backups enabled")?;
        let copy = crate::scheduler::scheduled_backups(&app).current(&app, config, std::time::Instant::now())?;
        // The copy takes time. Something may have started since.
        let waiting = waiting(&app).unwrap_or_else(|error| {
            tracing::warn!("[sleep] could not count what waits: {error:#}");
            None
        });
        let rest = |wake_at| Rest { reference: copy.object, created_at: copy.created_at, wake_at, waiting };
        Ok(next_job(&app, 1)?.map(rest))
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|answer| answer);
    match answer {
        Ok(Ok(rest)) => json_answer(StatusCode::OK, json!(rest)),
        Ok(Err(busy)) => json_answer(StatusCode::CONFLICT, json!({ "error": "busy", "reason": busy })),
        Err(error) => {
            tracing::warn!("[sleep] the workspace stays awake, as its backup failed: {error:#}");
            json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "backup_unavailable" }))
        }
    }
}
