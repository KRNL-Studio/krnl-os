use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use uuid::Uuid;

use super::{reconcile, Billing};
use crate::db::ControlDb;
use crate::gateway::Gateway;
use crate::{lifecycle, provisioning};

const LEASE: i64 = 90;
const EXPORT_LEASE: i64 = 3600;
pub(crate) const WORK_TIMEOUT: Duration = Duration::from_secs(60);

// Subscription leases carry the first due time before the nonce. During backoff
// the nonce is empty and lease_until is NULL. For older rows, subtract the minimum
// time spent in backoff to estimate when this reconciliation first became due.
pub(crate) const SUBSCRIPTION_PENDING_SINCE: &str = "
    CASE WHEN instr(j.lease_token, ':') > 0
         THEN CAST(substr(j.lease_token, 1, instr(j.lease_token, ':') - 1) AS INTEGER)
         ELSE j.run_after - 15 * ((1 << min(j.attempts, 8)) - 1) - 3600 * max(j.attempts - 8, 0)
    END";

pub(crate) struct Job {
    pub id: i64,
    pub action: String,
    pub reference: String,
    pub workspace: Option<String>,
    pub generation: Option<i64>,
    pub token: String,
    pub attempts: u32,
}

pub(crate) fn enqueue(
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

pub(crate) fn claim(conn: &mut Connection, env: &str, clock: i64, provision: bool) -> Result<Option<Job>> {
    claim_lane(conn, env, clock, provision, false)
}

pub(crate) fn claim_lane(
    conn: &mut Connection,
    env: &str,
    clock: i64,
    provision: bool,
    exports: bool,
) -> Result<Option<Job>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // A webhook's workspace may be unknown before the provider lookup. One billing lease
    // also serialises those deliveries with checkout recovery and scheduled reconciliation.
    let token = Uuid::new_v4().to_string();
    let job = tx
        .query_row(
            &format!(
                "UPDATE jobs AS j SET lease_token = CASE WHEN action = 'subscription'
                THEN ({SUBSCRIPTION_PENDING_SINCE}) || ':' || ?3 ELSE ?3 END,
                generation = CASE WHEN action = 'export' THEN (SELECT w.generation FROM workspaces w WHERE w.id = j.workspace_id) ELSE generation END,
                lease_until = CASE WHEN action = 'export' THEN ?6 ELSE ?4 END WHERE id = (
           SELECT j.id FROM jobs j WHERE j.environment = ?1 AND j.run_after <= ?2 AND (j.action = 'export') = ?7
              AND (j.lease_until IS NULL OR j.lease_until <= ?2)
              AND (
                (j.action IN ('webhook', 'checkout', 'subscription') AND NOT EXISTS
                  (SELECT 1 FROM jobs WHERE environment = ?1 AND lease_until > ?2
                     AND action IN ('webhook', 'checkout', 'subscription'))
                   AND NOT EXISTS (SELECT 1 FROM jobs WHERE environment = ?1 AND lease_until > ?2
                                  AND action IN ('delete', 'purge')))
                OR (j.action IN ('provision', 'suspend', 'resume', 'export', 'purge', 'delete') AND ?5
                  AND NOT EXISTS (SELECT 1 FROM workspace_restore_audit WHERE workspace_id = j.workspace_id
                                  AND finished_at IS NULL AND review IS NULL)
                  AND NOT EXISTS (SELECT 1 FROM image_upgrade_audit WHERE workspace_id = j.workspace_id AND finished_at IS NULL)
                  AND (j.action NOT IN ('purge', 'delete') OR (
                     j.deletion_started = 1 AND EXISTS (SELECT 1 FROM deletion_journal WHERE workspace_id = j.workspace_id)
                     AND NOT EXISTS (SELECT 1 FROM jobs WHERE environment = ?1 AND lease_until > ?2
                                     AND action IN ('webhook', 'checkout', 'subscription'))
                  ))
                  AND (j.action IN ('purge', 'delete') OR NOT EXISTS (
                     SELECT 1 FROM deletion_journal WHERE workspace_id = j.workspace_id
                  )) AND NOT EXISTS
                  (SELECT 1 FROM jobs WHERE workspace_id = j.workspace_id AND (
                     (lease_until > ?2 AND action IN ('provision', 'suspend', 'resume', 'purge', 'delete', 'export'))
                     OR (j.action = 'resume' AND action = 'suspend')
                     OR (j.action = 'export' AND action = 'suspend'
                         AND NOT EXISTS (SELECT 1 FROM workspace_exports WHERE id = j.reference AND expires_at <= ?2))
                  )))
              )
            ORDER BY CASE WHEN j.action = 'suspend' AND EXISTS (
                SELECT 1 FROM resources WHERE workspace_id = j.workspace_id AND lifecycle_step IS NULL
            ) THEN 0 ELSE 1 END,
            CASE WHEN ?7 THEN (SELECT export_last_claim FROM workspaces WHERE id = j.workspace_id) END,
            j.run_after, j.id LIMIT 1
         ) RETURNING id, action, reference, workspace_id, generation, attempts, lease_token"
            ),
            params![env, clock, token, clock + LEASE, provision, clock + EXPORT_LEASE, exports],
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
    if exports {
        if let Some(job) = &job {
            tx.execute(
                "UPDATE workspaces SET export_last_claim = (SELECT max(export_last_claim) + 1 FROM workspaces)
                 WHERE id = ?1",
                [&job.workspace],
            )?;
        }
    }
    tx.commit()?;
    Ok(job)
}

pub(super) async fn run(
    db: ControlDb,
    billing: Arc<Billing>,
    provisioning: Option<Arc<provisioning::Worker>>,
    gateway: Arc<Gateway>,
) {
    if let Some(worker) = provisioning.clone() {
        tokio::spawn(run_exports(db.clone(), billing.environment, worker));
    }
    loop {
        match tick(&db, &billing, provisioning.as_deref(), &gateway, crate::now).await {
            Ok(true) => continue,
            Ok(false) => (),
            Err(_) => tracing::error!("cloud worker database operation failed"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn run_exports(db: ControlDb, env: &'static str, worker: Arc<provisioning::Worker>) {
    loop {
        match export_tick(&db, env, &worker, crate::now).await {
            Ok(true) => continue,
            Ok(false) => (),
            Err(_) => tracing::error!("cloud export worker database operation failed"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

pub(crate) async fn export_tick(
    db: &ControlDb,
    env: &'static str,
    worker: &provisioning::Worker,
    clock: impl Fn() -> i64 + Copy + Send + Sync + 'static,
) -> Result<bool> {
    let Some(job) = db.run(move |conn| claim_lane(conn, env, clock(), true, true)).await? else { return Ok(false) };
    lifecycle::export::run(db, worker, job, clock).await?;
    Ok(true)
}

pub(crate) async fn tick(
    db: &ControlDb,
    billing: &Billing,
    provisioning: Option<&provisioning::Worker>,
    gateway: &Arc<Gateway>,
    clock: impl Fn() -> i64 + Copy + Send + Sync + 'static,
) -> Result<bool> {
    let env = billing.environment;
    let provision = provisioning.is_some();
    let sweep_gateway = gateway.clone();
    let (job, swept) = db
        .run(move |conn| {
            let now = clock();
            if let Some((workspace, generation)) = super::comp::expire(conn, env, now)? {
                sweep_gateway.disconnect_workspace(&workspace, Some(generation));
                return Ok((None, true));
            }
            let job = claim(conn, env, now, provision)?;
            // Process due reconciliation before expiring retained data.
            let purged = if provision
                && job
                    .as_ref()
                    .is_none_or(|job| !matches!(job.action.as_str(), "webhook" | "checkout" | "subscription"))
            {
                lifecycle::removal::sweep(conn, env, now)?
            } else {
                None
            };
            if let Some(id) = &purged {
                sweep_gateway.disconnect_workspace(id, None);
            }
            Ok((job, purged.is_some()))
        })
        .await?;
    let Some(job) = job else { return Ok(swept) };
    if matches!(job.action.as_str(), "purge" | "delete") {
        lifecycle::removal::run_step(db, provisioning.expect("removal worker"), billing, gateway, job, clock).await?;
        return Ok(true);
    }
    if job.action == "provision" {
        provisioning.expect("provisioning was enabled when claiming the job").run_step(db, job, clock).await?;
        return Ok(true);
    }
    if matches!(job.action.as_str(), "suspend" | "resume") {
        lifecycle::run_step(
            db,
            provisioning.expect("provisioning was enabled when claiming the job"),
            gateway,
            job,
            clock,
        )
        .await?;
        return Ok(true);
    }
    let result = tokio::time::timeout(WORK_TIMEOUT, reconcile::fetch(db, billing, &job, clock())).await;
    let gateway = gateway.clone();
    db.run(move |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = clock();
        if !lease_held(&tx, job.id, &job.token, now)? {
            return Ok(());
        }
        if job.action == "subscription" {
            let current: Option<i64> = tx
                .query_row(
                    "SELECT generation FROM workspaces WHERE id = ?1 AND generation IS NOT ?2 AND access_state NOT IN ('deleting', 'deleted')",
                    params![job.workspace, job.generation],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(generation) = current {
                // Discard work fetched for the old generation and keep the recurring job.
                tx.execute("UPDATE jobs SET generation = ?2 WHERE id = ?1", params![job.id, generation])?;
                reschedule(&tx, &job, now, 0)?;
                tx.commit()?;
                return Ok(());
            }
        }
        let mut revocation = None;
        let outcome = match result {
            Ok(Ok(work)) => reconcile::apply(&tx, env, &job, work, now, &mut revocation)?,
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
                revocation = reconcile::expire_unverified(&tx, env, &job, now)?.or(revocation);
                if job.attempts == 5 {
                    tracing::warn!(job_id = job.id, "billing reconciliation still needs verification");
                }
                retry(&tx, &job, now)?;
            }
            reconcile::Outcome::At(time) => reschedule(&tx, &job, time, 0)?,
        }
        tx.commit()?;
        if let Some((workspace, old_generation)) = revocation {
            gateway.disconnect_workspace(&workspace, Some(old_generation));
        }
        Ok(())
    })
    .await?;
    Ok(true)
}

pub(crate) fn lease_held(conn: &Connection, job: i64, token: &str, now: i64) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM jobs WHERE id = ?1 AND lease_token = ?2 AND lease_until > ?3)",
        params![job, token, now],
        |row| row.get(0),
    )?)
}

pub(crate) fn retry(conn: &Connection, job: &Job, now: i64) -> Result<()> {
    let delay = (15 * (1_i64 << job.attempts.min(8))).min(3600);
    reschedule(conn, job, now + delay, job.attempts.saturating_add(1))
}

pub(crate) fn reschedule(conn: &Connection, job: &Job, at: i64, attempts: u32) -> Result<()> {
    let pending_token = if job.action == "subscription" && attempts > 0 {
        job.token.split_once(':').map(|(since, _)| format!("{since}:"))
    } else {
        None
    };
    conn.execute(
        "UPDATE jobs SET run_after = ?2, attempts = ?3, lease_token = ?4, lease_until = NULL WHERE id = ?1",
        params![job.id, at, attempts, pending_token],
    )?;
    Ok(())
}
