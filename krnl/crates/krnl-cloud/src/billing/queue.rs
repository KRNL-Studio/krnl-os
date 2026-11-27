use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use super::{reconcile, Billing};
use crate::db::ControlDb;

const LEASE: i64 = 90;
const WORK_TIMEOUT: Duration = Duration::from_secs(60);

pub(super) struct Job {
    pub id: i64,
    pub action: String,
    pub reference: String,
    pub workspace: Option<String>,
    pub generation: Option<i64>,
    pub token: String,
    pub attempts: u32,
}

pub(super) fn enqueue(
    conn: &Connection,
    env: &str,
    action: &str,
    reference: &str,
    workspace: Option<(&str, i64)>,
    run_after: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(environment, action, reference) DO NOTHING",
        params![env, action, reference, workspace.map(|w| w.0), workspace.map(|w| w.1), run_after],
    )?;
    Ok(())
}

fn claim(conn: &mut Connection, env: &str, clock: i64) -> Result<Option<Job>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // A webhook's workspace may be unknown before the provider lookup. One billing lease
    // also serialises those deliveries with checkout recovery and scheduled reconciliation.
    let token = Uuid::new_v4().to_string();
    let job = tx
        .query_row(
            "UPDATE jobs SET lease_token = ?3, lease_until = ?4 WHERE id = (
           SELECT id FROM jobs WHERE environment = ?1 AND run_after <= ?2 AND action <> 'provision'
              AND NOT EXISTS (SELECT 1 FROM jobs WHERE environment = ?1 AND lease_until > ?2 AND action <> 'provision')
            ORDER BY run_after, id LIMIT 1
         ) RETURNING id, action, reference, workspace_id, generation, attempts, lease_token",
            params![env, clock, token, clock + LEASE],
            |row| {
                Ok(Job {
                    id: row.get(0)?,
                    action: row.get(1)?,
                    reference: row.get(2)?,
                    workspace: row.get(3)?,
                    generation: row.get(4)?,
                    attempts: row.get(5)?,
                    token: row.get(6)?,
                })
            },
        )
        .optional()?;
    tx.commit()?;
    Ok(job)
}

pub(super) async fn run(db: ControlDb, billing: Arc<Billing>) {
    loop {
        match tick(&db, &billing, crate::now).await {
            Ok(true) => continue,
            Ok(false) => (),
            Err(_) => tracing::error!("billing worker database operation failed"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

pub(super) async fn tick(
    db: &ControlDb,
    billing: &Billing,
    clock: impl Fn() -> i64 + Copy + Send + 'static,
) -> Result<bool> {
    let env = billing.environment;
    let Some(job) = db.run(move |conn| claim(conn, env, clock())).await? else { return Ok(false) };
    let result = tokio::time::timeout(WORK_TIMEOUT, reconcile::fetch(db, billing, &job)).await;
    db.run(move |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = clock();
        let still_leased: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM jobs WHERE id = ?1 AND lease_token = ?2 AND lease_until > ?3)",
            params![job.id, job.token, now],
            |row| row.get(0),
        )?;
        if !still_leased {
            return Ok(());
        }
        let outcome = match result {
            Ok(Ok(work)) => reconcile::apply(&tx, env, &job, work, now)?,
            Ok(Err(error))
                if job.action == "webhook"
                    && job.attempts >= 3
                    && error
                        .downcast_ref::<reqwest::Error>()
                        .is_some_and(|error| error.status() == Some(reqwest::StatusCode::NOT_FOUND)) =>
            {
                reconcile::Outcome::Done("quarantined")
            }
            _ => reconcile::Outcome::Retry,
        };
        match outcome {
            reconcile::Outcome::Done(result) => {
                if job.action == "webhook" {
                    tx.execute(
                        "UPDATE webhook_inbox SET result = ?3 WHERE environment = ?1 AND delivery_id = ?2",
                        params![env, job.reference, result],
                    )?;
                }
                tx.execute("DELETE FROM jobs WHERE id = ?1", [job.id])?;
            }
            reconcile::Outcome::Retry => {
                reconcile::expire_unverified(&tx, env, &job, now)?;
                let delay = (15 * (1_i64 << job.attempts.min(8))).min(3600);
                if job.attempts == 5 {
                    tracing::warn!(job_id = job.id, "billing reconciliation still needs verification");
                }
                reschedule(&tx, &job, now + delay, job.attempts.saturating_add(1))?;
            }
            reconcile::Outcome::At(time) => reschedule(&tx, &job, time, 0)?,
        }
        tx.commit()?;
        Ok(())
    })
    .await?;
    Ok(true)
}

fn reschedule(conn: &Connection, job: &Job, at: i64, attempts: u32) -> Result<()> {
    conn.execute(
        "UPDATE jobs SET run_after = ?2, attempts = ?3, lease_token = NULL, lease_until = NULL WHERE id = ?1",
        params![job.id, at, attempts],
    )?;
    Ok(())
}
