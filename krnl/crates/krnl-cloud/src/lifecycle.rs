//! Close and retain a provisioned workspace, or reopen the same machine after recovery.

use anyhow::{Context, Result};
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use crate::billing::queue::{self, Job};
use crate::db::ControlDb;
use crate::email::{self, Notice};
use crate::gateway::Gateway;
use crate::policy::SUSPENDED_DATA_RETENTION_DAYS;
use crate::providers::Error;
use crate::provisioning::{core::VerifiedBackup, journal::Lease, Worker};

pub(crate) mod export;
pub(crate) mod manage;
pub(crate) mod removal;

const RETENTION: i64 = SUSPENDED_DATA_RETENTION_DAYS as i64 * 86_400;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    Fence,
    Backup,
    Stop,
    Start,
    Open,
}

pub(crate) fn managed(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM resources r JOIN workspaces w ON w.id = r.workspace_id
            WHERE w.id = ?1 AND r.provision_step = 'complete' AND r.provision_generation = w.generation
              AND r.provision_review IS NULL
         )",
        [id],
        |row| row.get(0),
    )?)
}

pub(crate) fn request_resume(tx: &Transaction<'_>, env: &str, id: &str, generation: i64, now: i64) -> Result<()> {
    let (suspended, within_retention, needs_review): (bool, bool, bool) = tx.query_row(
        "SELECT w.access_state = 'suspended', w.retention_deadline IS NULL OR w.retention_deadline > ?2, r.lifecycle_review IS NOT NULL
            FROM workspaces w LEFT JOIN resources r ON w.id = r.workspace_id WHERE w.id = ?1",
        params![id, now],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if suspended && within_retention && cancel_pending_removal(tx, id)? && !needs_review {
        queue::enqueue(tx, env, "resume", id, Some((id, generation)), now)?;
    }
    Ok(())
}

pub(crate) async fn run_step(
    db: &ControlDb,
    worker: &Worker,
    gateway: &Gateway,
    mut job: Job,
    clock: impl Fn() -> i64 + Copy + Send + Sync + 'static,
) -> Result<()> {
    let lease = Lease::new(db.clone(), &job, clock).context("invalid lifecycle job")?;
    let (job, step) = db
        .run(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let step = if lease.held(&tx, clock())? { prepare(&tx, &mut job, clock())? } else { None };
            tx.commit()?;
            Ok((job, step))
        })
        .await?;
    let Some(step) = step else { return Ok(()) };
    let lease = Lease::new(db.clone(), &job, clock).context("invalid lifecycle checkpoint")?;
    if job.action == "suspend" {
        // Replay the disconnect if the process stopped after committing the closed route.
        gateway.disconnect_workspace(&job.reference, Some(lease.generation - 1));
    }
    let result = tokio::time::timeout(queue::WORK_TIMEOUT, worker.advance_lifecycle(&lease, step))
        .await
        .unwrap_or(Err(Error::Uncertain));

    db.run(move |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = clock();
        if lease.held(&tx, now)? && current(&tx, &job)?.is_some() {
            finish(&tx, &job, step, result, now)?;
        }
        tx.commit()?;
        Ok(())
    })
    .await
}

struct Current {
    access: String,
    until: Option<i64>,
    retention: Option<i64>,
    checkpoint: Option<String>,
}

fn current(conn: &Connection, job: &Job) -> Result<Option<Current>> {
    Ok(conn
        .query_row(
            "SELECT w.access_state, w.billing_access_until, w.retention_deadline, r.lifecycle_step
             FROM workspaces w JOIN resources r ON r.workspace_id = w.id
             WHERE w.id = ?1 AND w.generation = ?2 AND r.provision_generation = w.generation
               AND r.provision_step = 'complete' AND r.provision_review IS NULL AND r.lifecycle_review IS NULL",
            params![job.reference, job.generation],
            |row| {
                Ok(Current { access: row.get(0)?, until: row.get(1)?, retention: row.get(2)?, checkpoint: row.get(3)? })
            },
        )
        .optional()?)
}

fn prepare(tx: &Transaction<'_>, job: &mut Job, now: i64) -> Result<Option<Step>> {
    let Some(state) = current(tx, job)? else { return complete(tx, job) };
    let id = &job.reference;
    let step = match (job.action.as_str(), state.access.as_str(), state.checkpoint.as_deref()) {
        ("suspend", "active" | "suspended", None) => {
            close_route(tx, job, now)?;
            Step::Fence
        }
        ("suspend", "suspended", Some("fence")) => Step::Fence,
        ("suspend", "suspended", Some("backup")) => Step::Backup,
        ("suspend", "suspended", Some("stop")) => Step::Stop,
        ("resume", "suspended", Some(checkpoint @ ("suspended" | "start" | "open"))) => {
            if state.until.is_none_or(|end| end <= now) {
                if checkpoint != "suspended" {
                    suspend_again(tx, job, now)?;
                }
                return complete(tx, job);
            }
            if checkpoint == "suspended" {
                let queued_at: i64 =
                    tx.query_row("SELECT run_after FROM jobs WHERE id = ?1", [job.id], |row| row.get(0))?;
                if state.retention.is_none_or(|deadline| deadline <= queued_at) {
                    return complete(tx, job);
                }
            }
            if !cancel_pending_removal(tx, id)? {
                return complete(tx, job);
            }
            if checkpoint == "open" {
                Step::Open
            } else {
                tx.execute("UPDATE resources SET lifecycle_step = 'start' WHERE workspace_id = ?1", [id])?;
                Step::Start
            }
        }
        _ => return complete(tx, job),
    };
    Ok(Some(step))
}

fn close_route(tx: &Transaction<'_>, job: &mut Job, now: i64) -> Result<()> {
    let id = &job.reference;
    tx.execute(
        "UPDATE workspaces SET access_state = 'suspended', suspended_at = coalesce(suspended_at, ?2),
            retention_deadline = NULL WHERE id = ?1",
        params![id, now],
    )?;
    job.generation = Some(revoke_ingress(tx, id, job.generation.context("missing generation")?)?);
    Ok(())
}

pub(crate) fn revoke_ingress(tx: &Transaction<'_>, id: &str, old_generation: i64) -> Result<i64> {
    let generation: i64 = tx.query_row(
        "UPDATE workspaces SET generation = generation + 1 WHERE id = ?1 AND generation = ?2 RETURNING generation",
        params![id, old_generation],
        |row| row.get(0),
    )?;
    tx.execute(
        "UPDATE resources SET provision_generation = ?2,
            lifecycle_step = CASE WHEN provision_step = 'complete' AND provision_review IS NULL THEN 'fence'
                                  ELSE lifecycle_step END
         WHERE workspace_id = ?1 AND provision_generation = ?3",
        params![id, generation, old_generation],
    )?;
    // Subscriptions and provisioning checkpoints survive suspension. Move their jobs
    // forward while workers still hold the old generation for any in-flight results.
    tx.execute(
        "UPDATE checkout_attempts SET generation = ?2 WHERE workspace_id = ?1 AND generation = ?3
           AND (state = 'open' OR id IN (SELECT attempt_id FROM subscriptions WHERE workspace_id = ?1 AND current = 1))",
        params![id, generation, old_generation],
    )?;
    tx.execute(
        "UPDATE jobs SET generation = ?2 WHERE workspace_id = ?1 AND generation = ?3
           AND action IN ('checkout', 'subscription', 'provision', 'suspend', 'resume')",
        params![id, generation, old_generation],
    )?;
    Ok(generation)
}

fn cancel_pending_removal(tx: &Transaction<'_>, id: &str) -> Result<bool> {
    // An expired lease still records a claim. Attempts cover removals waiting to retry.
    tx.execute(
        "DELETE FROM jobs WHERE workspace_id = ?1 AND action IN ('purge', 'delete')
           AND attempts = 0 AND deletion_started = 0 AND lease_token IS NULL AND lease_until IS NULL",
        [id],
    )?;
    let started: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM jobs WHERE workspace_id = ?1 AND action IN ('purge', 'delete'))",
        [id],
        |row| row.get(0),
    )?;
    if started {
        tx.execute(
            "UPDATE resources SET lifecycle_review = 'workspace removal was already claimed'
             WHERE workspace_id = ?1 AND lifecycle_review IS NULL",
            [id],
        )?;
    }
    Ok(!started)
}

fn suspend_again(tx: &Transaction<'_>, job: &Job, now: i64) -> Result<()> {
    let id = &job.reference;
    tx.execute("UPDATE resources SET lifecycle_step = 'fence' WHERE workspace_id = ?1", [id])?;
    tx.execute("UPDATE workspaces SET retention_deadline = NULL WHERE id = ?1", [id])?;
    let env: String = tx.query_row("SELECT environment FROM jobs WHERE id = ?1", [job.id], |row| row.get(0))?;
    queue::enqueue(tx, &env, "suspend", id, job.generation.map(|g| (id.as_str(), g)), now)
}

fn finish(
    tx: &Transaction<'_>,
    job: &Job,
    step: Step,
    result: crate::providers::Result<Option<VerifiedBackup>>,
    now: i64,
) -> Result<()> {
    let id = &job.reference;
    let backup = match result {
        Ok(backup) => backup,
        Err(error) => {
            let reason = match (step, error) {
                (Step::Backup, _) => "final backup could not be verified",
                (_, Error::OperatorReview(reason)) => reason,
                (_, Error::Config(_)) => "lifecycle configuration is invalid",
                _ => return queue::retry(tx, job, now),
            };
            tx.execute("UPDATE resources SET lifecycle_review = ?2 WHERE workspace_id = ?1", params![id, reason])?;
            tracing::warn!(job_id = job.id, "workspace lifecycle needs operator review");
            return complete(tx, job).map(drop);
        }
    };
    let next = match step {
        Step::Fence => "backup",
        Step::Backup => {
            let backup = backup.context("verified backup receipt is missing")?;
            tx.execute(
                "UPDATE resources SET last_verified_backup = ?2, last_verified_backup_at = ?3 WHERE workspace_id = ?1",
                params![id, backup.reference, backup.created_at],
            )?;
            "stop"
        }
        Step::Stop => {
            let retention_deadline = now + RETENTION;
            tx.execute("UPDATE workspaces SET retention_deadline = ?2 WHERE id = ?1", params![id, retention_deadline])?;
            let event = format!("lifecycle:{}:{retention_deadline}", job.generation.context("missing generation")?);
            email::enqueue(tx, id, &event, Notice::Suspended { retention_deadline }, now)?;
            email::supersede_stale_billing_notices(tx, id, None)?;
            tx.execute("UPDATE resources SET lifecycle_step = 'suspended' WHERE workspace_id = ?1", [id])?;
            return complete(tx, job).map(drop);
        }
        Step::Start => "open",
        Step::Open => {
            if !cancel_pending_removal(tx, id)? {
                return complete(tx, job).map(drop);
            }
            let opened = tx.execute(
                "UPDATE workspaces SET access_state = 'active', retention_deadline = NULL, suspended_at = NULL
                 WHERE id = ?1 AND generation = ?2 AND access_state = 'suspended' AND billing_access_until > ?3",
                params![id, job.generation, now],
            )?;
            if opened == 0 {
                suspend_again(tx, job, now)?;
            } else {
                tx.execute("UPDATE resources SET lifecycle_step = NULL WHERE workspace_id = ?1", [id])?;
                email::supersede_stale_billing_notices(tx, id, None)?;
            }
            return complete(tx, job).map(drop);
        }
    };
    tx.execute("UPDATE resources SET lifecycle_step = ?2 WHERE workspace_id = ?1", params![id, next])?;
    queue::reschedule(tx, job, now, 0)
}

fn complete(tx: &Transaction<'_>, job: &Job) -> Result<Option<Step>> {
    tx.execute("DELETE FROM jobs WHERE id = ?1", [job.id])?;
    Ok(None)
}

#[cfg(test)]
mod tests;
