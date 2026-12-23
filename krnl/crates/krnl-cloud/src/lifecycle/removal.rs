use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::json;

use crate::billing::{queue, Billing};
use crate::db::ControlDb;
use crate::gateway::Gateway;
use crate::providers::Error;
use crate::provisioning::{journal::Lease, Worker};
use crate::{db_result, now, require_fresh_sign_in, session_digest, Dashboard, HttpResult};

const REAUTH_AGE: Duration = Duration::from_secs(300);
// Fly retains residual encrypted backups for up to 90 days.
const PHYSICAL_EXPIRY: i64 = 90 * 86_400;

#[derive(Deserialize)]
pub(crate) struct Confirm {
    confirm_slug: String,
}

pub(crate) async fn request(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Confirm>,
) -> HttpResult<Response> {
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, headers.get("x-csrf-token").and_then(|v| v.to_str().ok()))?;
    let owner = state.account(digest).await?;
    let gateway = state.gateway.clone();
    db_result(
        state
            .db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let now = now();
                let workspace: Option<(String, String, i64)> = tx
                    .query_row(
                        "SELECT slug, access_state, generation FROM workspaces
             WHERE id = ?1 AND owner_id = ?2 AND slug IS NOT NULL",
                        params![id, owner],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()?;
                let Some((slug, access, generation)) = workspace else { return Ok(Err(StatusCode::NOT_FOUND)) };
                let signed_in: Option<Option<i64>> = tx
                    .query_row(
                        "SELECT authenticated_at FROM dashboard_sessions
             WHERE digest = ?1 AND account_id = ?2 AND access_until > ?3 AND expires_at > ?3",
                        params![digest, owner, now],
                        |row| row.get(0),
                    )
                    .optional()?;
                if require_fresh_sign_in(signed_in.flatten(), now, REAUTH_AGE).is_err() {
                    return Ok(Ok((
                        StatusCode::FORBIDDEN,
                        Json(json!({"error": "reauth_required", "reauth_url": "/reauth"})),
                    )
                        .into_response()));
                }
                if input.confirm_slug != slug {
                    return Ok(Ok(
                        (StatusCode::BAD_REQUEST, Json(json!({"error": "slug_confirmation_mismatch"}))).into_response()
                    ));
                }
                if matches!(access.as_str(), "active" | "suspended") {
                    let env: String =
                        tx.query_row("SELECT environment FROM billing_installation WHERE singleton = 1", [], |row| {
                            row.get(0)
                        })?;
                    begin(&tx, &env, &id, generation, Some(&owner), now)?;
                } else if !matches!(access.as_str(), "deleting" | "deleted") {
                    return Ok(Err(StatusCode::CONFLICT));
                }
                let record: Option<(i64, Option<i64>)> = tx
                    .query_row(
                        "SELECT requested_at, physical_expiry_at FROM deletion_journal WHERE workspace_id = ?1",
                        [&id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()?;
                let Some((requested_at, expiry)) = record else { return Ok(Err(StatusCode::GONE)) };
                tx.commit()?;
                gateway.disconnect_workspace(&id, None);
                let status = if expiry.is_some() { StatusCode::OK } else { StatusCode::ACCEPTED };
                Ok(Ok((
                    status,
                    Json(json!({
                        "status": if expiry.is_some() {"deleted"} else {"deleting"},
                        "recovery_deadline": requested_at,
                        "physical_expiry_at": expiry,
                    })),
                )
                    .into_response()))
            })
            .await,
    )?
}

fn begin(tx: &Transaction<'_>, env: &str, id: &str, generation: i64, owner: Option<&str>, now: i64) -> Result<()> {
    let (action, reason) = if owner.is_some() { ("delete", "owner_requested") } else { ("purge", "retention_expired") };
    tx.execute(
        "INSERT INTO deletion_journal (workspace_id, slug, reason, requested_by, requested_at)
         SELECT id, slug, ?2, ?3, ?4 FROM workspaces WHERE id = ?1",
        params![id, reason, owner, now],
    )?;
    tx.execute("UPDATE workspaces SET access_state = 'deleting' WHERE id = ?1", [id])?;
    let generation = super::revoke_ingress(tx, id, generation)?;
    tx.execute(
        "INSERT INTO resources (workspace_id, provision_generation) VALUES (?1, ?2)
         ON CONFLICT (workspace_id) DO UPDATE SET provision_generation = excluded.provision_generation",
        params![id, generation],
    )?;
    tx.execute(
        "UPDATE workspace_exports SET state = 'expired', encrypted_unlock_key = NULL WHERE workspace_id = ?1",
        [id],
    )?;
    queue::enqueue(tx, env, action, id, Some((id, generation)), now)?;
    tx.execute(
        "UPDATE jobs SET deletion_started = 1, generation = ?2 WHERE workspace_id = ?1 AND action = ?3",
        params![id, generation, action],
    )?;
    Ok(())
}

pub(crate) fn sweep(conn: &mut Connection, env: &str, now: i64) -> Result<Option<String>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // Bring forward a long-horizon poll at the deadline without clobbering backoff or renewal polls.
    const RENEWAL_POLL_WINDOW: i64 = 15 * 60;
    tx.execute(
        "INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
         SELECT s.environment, 'subscription', s.subscription_id, w.id, w.generation, ?1
         FROM workspaces w JOIN subscriptions s ON s.workspace_id = w.id
         WHERE s.environment = ?2 AND s.current = 1 AND w.access_state = 'suspended'
           AND w.slug IS NOT NULL AND w.retention_deadline <= ?1
           AND coalesce(w.billing_access_until, 0) <= ?1
           AND coalesce(w.retention_billing_verified_at, 0) < w.retention_deadline
         ON CONFLICT (environment, action, reference) DO UPDATE SET run_after = excluded.run_after
         WHERE jobs.attempts = 0 AND jobs.run_after > ?1 + ?3 AND coalesce(jobs.lease_until, 0) <= ?1",
        params![now, env, RENEWAL_POLL_WINDOW],
    )?;
    // Only a verified stop writes 'suspended'. A resume replaces it before starting
    // the machine. Check that checkpoint and its receipt even if a deadline survived.
    // Abandoned provisioning can also expire before a core was ever created.
    // A missing machine ID alone cannot rule out a lost create reply.
    let due: Option<(String, i64)> = tx
        .query_row(
            "SELECT w.id, w.generation FROM workspaces w
         LEFT JOIN resources r ON r.workspace_id = w.id
         WHERE w.access_state = 'suspended' AND w.slug IS NOT NULL AND w.retention_deadline <= ?1
           AND (r.workspace_id IS NULL OR r.provision_generation = w.generation)
           AND ((r.provision_step = 'complete' AND r.lifecycle_step = 'suspended'
                 AND length(trim(r.last_verified_backup)) > 0 AND r.last_verified_backup_at > 0)
             OR (w.observed_state = 'unprovisioned' AND r.provision_step IS NOT 'complete'
                 AND r.lifecycle_step IS NULL AND r.fly_machine_id IS NULL AND r.upstream_addr IS NULL
                 AND r.last_verified_backup IS NULL AND NOT EXISTS (
                     SELECT 1 FROM resource_create_attempts a WHERE a.workspace_id = w.id AND a.kind = 'fly_machine_id')))
           AND coalesce(w.billing_access_until, 0) <= ?1
           AND (w.retention_billing_verified_at >= w.retention_deadline OR NOT EXISTS (
                 SELECT 1 FROM subscriptions s WHERE s.workspace_id = w.id AND s.environment = ?2 AND s.current = 1))
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.environment = ?2
                           AND (j.workspace_id = w.id OR j.workspace_id IS NULL)
                           AND (j.action = 'webhook' OR (j.action = 'subscription'
                                AND (j.attempts > 0 OR j.lease_until > ?1 OR j.run_after <= ?1))))
           AND NOT EXISTS (SELECT 1 FROM checkout_attempts a
                           WHERE a.workspace_id = w.id AND a.environment = ?2 AND a.state = 'open')
         ORDER BY w.retention_deadline, w.id LIMIT 1",
            params![now, env],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((id, generation)) = due else {
        tx.commit()?;
        return Ok(None);
    };
    begin(&tx, env, &id, generation, None, now)?;
    tx.commit()?;
    Ok(Some(id))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Step {
    Billing,
    Freeze,
    Machine,
    Volume,
    App,
    Objects,
    Bucket,
    Token,
    Escrow,
    Workos,
    Complete,
}

const STEPS: [(Step, &str); 11] = [
    (Step::Billing, "billing_cancelled_at"),
    (Step::Freeze, "routing_frozen_at"),
    (Step::Machine, "machine_deleted_at"),
    (Step::Volume, "volume_deleted_at"),
    (Step::App, "app_deleted_at"),
    (Step::Objects, "r2_objects_deleted_at"),
    (Step::Bucket, "r2_bucket_deleted_at"),
    (Step::Token, "r2_token_deleted_at"),
    (Step::Escrow, "escrow_deleted_at"),
    (Step::Workos, "workos_deleted_at"),
    (Step::Complete, "completed_at"),
];

pub(crate) async fn run_step(
    db: &ControlDb,
    worker: &Worker,
    billing: &Billing,
    gateway: &Gateway,
    job: queue::Job,
    clock: impl Fn() -> i64 + Copy + Send + Sync + 'static,
) -> Result<()> {
    let lease = Lease::new(db.clone(), &job, clock).context("invalid removal job")?;
    let next = lease
        .journal(lease.workspace, |conn, id| {
            let columns = STEPS
                .map(|(step, column)| match step {
                    Step::Escrow => "coalesce(escrow_deleted_at, nullif(escrow_tombstoned, 0))",
                    _ => column,
                })
                .join(", ");
            Ok(conn.query_row(
                &format!("SELECT {columns} FROM deletion_journal WHERE workspace_id = ?1"),
                [id],
                |row| {
                    for (index, checkpoint) in STEPS.into_iter().enumerate() {
                        if row.get::<_, Option<i64>>(index)?.is_none() {
                            return Ok(Some(checkpoint));
                        }
                    }
                    Ok(None)
                },
            )?)
        })
        .await?;
    gateway.disconnect_workspace(&job.reference, None);
    let Some((step, column)) = next else { return Ok(()) };
    let result = tokio::time::timeout(queue::WORK_TIMEOUT, async {
        match step {
            Step::Billing => billing.cancel_workspace(db, &job, clock).await.map(|complete| complete.then_some(false)),
            Step::Freeze | Step::Complete => Ok(Some(false)),
            _ => worker.remove_workspace_resource(&lease, step).await.map(Some).map_err(anyhow::Error::from),
        }
    })
    .await;
    db.run(move |conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = clock();
        if !lease.held(&tx, now)? { return Ok(()) }
        let id = &job.reference;
        match result {
            Ok(Ok(None)) => queue::reschedule(&tx, &job, now, 0)?,
            Ok(Ok(Some(escrow_tombstoned))) => {
                tx.execute(
                    &format!("UPDATE deletion_journal SET {column} = ?2 WHERE workspace_id = ?1"),
                    params![id, now],
                )?;
                if step == Step::Freeze {
                    tx.execute(
                        "UPDATE workspaces SET access_state = 'deleted', observed_state = 'deleting',
                         generation = generation + 1 WHERE id = ?1",
                        [id],
                    )?;
                    tx.execute("UPDATE resources SET provision_generation = provision_generation + 1 WHERE workspace_id = ?1", [id])?;
                    tx.execute("UPDATE jobs SET generation = generation + 1 WHERE id = ?1", [job.id])?;
                } else if step == Step::Escrow && escrow_tombstoned {
                    tx.execute("UPDATE deletion_journal SET escrow_tombstoned = 1, escrow_deleted_at = NULL WHERE workspace_id = ?1", [id])?;
                }
                if step == Step::Complete {
                    tx.execute(
                        "UPDATE deletion_journal SET tombstone_recorded_at = ?2, physical_expiry_at = ?3 WHERE workspace_id = ?1",
                        params![id, now, now + PHYSICAL_EXPIRY],
                    )?;
                    tx.execute(
                        "UPDATE workspaces SET observed_state = 'deleted', display_name = slug, name_now = NULL, billing_state = 'cancelled',
                         billing_access_until = NULL, retention_deadline = NULL, suspended_at = NULL, workos_org_id = NULL WHERE id = ?1",
                        [id],
                    )?;
                    tx.execute("DELETE FROM resource_create_attempts WHERE workspace_id = ?1", [id])?;
                    tx.execute("DELETE FROM resources WHERE workspace_id = ?1", [id])?;
                    tx.execute("DELETE FROM space_counts WHERE workspace = ?1", [id])?;
                    tx.execute("DELETE FROM jobs WHERE workspace_id = ?1 AND action <> 'webhook'", [id])?;
                    tx.execute(
                        "UPDATE workspace_exports SET object_key = NULL, sha256 = NULL, bytes = NULL WHERE workspace_id = ?1",
                        [id],
                    )?;
                } else {
                    queue::reschedule(&tx, &job, now, 0)?;
                }
            }
            error => {
                let reason = match &error {
                    Ok(Err(e)) => match e.downcast_ref::<Error>() {
                        Some(Error::OperatorReview(reason)) => Some(*reason),
                        _ => None,
                    },
                    _ => None,
                };
                if reason.is_some() || job.attempts == 5 {
                    tracing::warn!(job_id = job.id, workspace = %id, ?step, reason = reason.unwrap_or("removal still retrying"), "workspace removal needs verification");
                }
                queue::retry(&tx, &job, now)?;
            }
        }
        tx.commit()?;
        Ok(())
    }).await
}
