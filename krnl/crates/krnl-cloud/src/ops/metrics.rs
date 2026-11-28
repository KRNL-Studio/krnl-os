use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

use anyhow::Result;
use axum::http::StatusCode;
use krnl_store::rusqlite::Connection;
use serde::Serialize;

#[derive(Default)]
pub(super) struct HttpCounters {
    client_errors: AtomicU64,
    server_errors: AtomicU64,
    route_failures: AtomicU64,
}

impl HttpCounters {
    pub(super) fn record(&self, status: StatusCode, tenant: bool) {
        if status.is_client_error() {
            self.client_errors.fetch_add(1, Relaxed);
        }
        if status.is_server_error() {
            self.server_errors.fetch_add(1, Relaxed);
        }
        if tenant
            && matches!(status, StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT)
        {
            self.route_failures.fetch_add(1, Relaxed);
        }
    }

    pub(super) fn read(&self) -> HttpMetrics {
        HttpMetrics {
            client_errors: self.client_errors.load(Relaxed),
            server_errors: self.server_errors.load(Relaxed),
            route_failures: self.route_failures.load(Relaxed),
        }
    }
}

#[derive(Serialize)]
pub(super) struct HttpMetrics {
    client_errors: u64,
    server_errors: u64,
    route_failures: u64,
}

#[derive(Serialize)]
pub(super) struct Workspace {
    workspace_id: String,
    slug: Option<String>,
    plan: String,
    access_state: String,
    billing_state: String,
    observed_state: String,
    image_digest: Option<String>,
    last_verified_backup_at: Option<i64>,
    backup_age_secs: Option<i64>,
    oldest_pending_job_age_secs: Option<i64>,
    needs_review: bool,
    cpu_seconds: Option<f64>,
    r2_bytes: Option<u64>,
    volume_used_pct: Option<f64>,
    #[serde(skip)]
    active: bool,
    #[serde(skip)]
    provisioning: bool,
    #[serde(skip)]
    suspended: bool,
    #[serde(skip)]
    writer_age_secs: i64,
}

#[derive(Serialize)]
struct Alert {
    code: &'static str,
    workspace_id: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Fleet {
    active: usize,
    provisioning: usize,
    suspended: usize,
    needs_review: usize,
    http: Option<HttpMetrics>,
    oldest_unhandled_payment_job_age_secs: Option<i64>,
    payment_reconciliation_lag_secs: Option<i64>,
    control_db_backup_configured: bool,
    control_db_last_backup_at: Option<i64>,
}

#[derive(Serialize)]
pub(crate) struct Snapshot {
    generated_at: i64,
    fleet: Fleet,
    workspaces: Vec<Workspace>,
    alerts: Vec<Alert>,
}

// Webhook and checkout ages survive queue retries. The other jobs only record their next due time.
const JOB_AGES: &str = "
    WITH pending AS (
        SELECT j.action, j.workspace_id,
               coalesce(i.received_at, c.created_at, j.run_after) AS pending_since,
               j.run_after
          FROM jobs j
          LEFT JOIN webhook_inbox i ON j.action = 'webhook'
               AND i.environment = j.environment AND i.delivery_id = j.reference
          LEFT JOIN checkout_attempts c ON j.action = 'checkout'
               AND c.environment = j.environment AND c.id = j.reference
    )";

fn elapsed(now: i64, since: i64) -> i64 {
    now.saturating_sub(since).max(0)
}

pub(super) fn snapshot(
    conn: &Connection,
    now: i64,
    http: Option<HttpMetrics>,
    backup_configured: bool,
    latest: i64,
) -> Result<Snapshot> {
    let tx = conn.unchecked_transaction()?;
    let resource_columns = tx
        .prepare("PRAGMA table_info(resources)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let usage = |name| {
        if resource_columns.iter().any(|column| column == name) {
            format!("r.{name}")
        } else {
            "NULL".to_owned()
        }
    };
    let (payment_since, reconcile_since): (Option<i64>, Option<i64>) = tx.query_row(
        &format!(
            "{JOB_AGES} SELECT min(pending_since),
                min(CASE WHEN action = 'subscription' AND run_after <= ?1 THEN run_after END)
             FROM pending WHERE action <> 'provision' AND pending_since <= ?1"
        ),
        [now],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let workspaces = tx
        .prepare(&format!(
            "{JOB_AGES}
            SELECT w.id, w.slug, w.plan, w.access_state, w.billing_state, w.observed_state,
                   r.installed_image_digest, r.last_verified_backup_at,
                   p.oldest,
                   r.provision_review IS NOT NULL OR EXISTS (
                       SELECT 1 FROM checkout_attempts c JOIN billing_review b ON b.attempt_id = c.id
                        WHERE c.workspace_id = w.id AND b.environment = c.environment
                   ),
                   {cpu}, {bytes}, {volume},
                   w.access_state = 'active' AND (w.billing_access_until IS NULL OR w.billing_access_until > ?1),
                   EXISTS (SELECT 1 FROM jobs j WHERE j.workspace_id = w.id AND j.action = 'provision'
                       AND j.generation = w.generation),
                   w.access_state = 'suspended' OR (w.access_state = 'active' AND w.billing_access_until <= ?1
                       AND w.billing_access_until IS NOT NULL),
                   w.created_at
              FROM workspaces w
              LEFT JOIN resources r ON r.workspace_id = w.id
              LEFT JOIN (
                  SELECT workspace_id, min(pending_since) AS oldest FROM pending
                    WHERE workspace_id IS NOT NULL AND pending_since <= ?1 GROUP BY workspace_id
              ) p ON p.workspace_id = w.id
             ORDER BY w.id",
            cpu = usage("cpu_seconds"),
            bytes = usage("r2_bytes"),
            volume = usage("volume_used_pct"),
        ))?
        .query_map([now], |row| {
            let last_verified_backup_at = row.get(7)?;
            Ok(Workspace {
                workspace_id: row.get(0)?,
                slug: row.get(1)?,
                plan: row.get(2)?,
                access_state: row.get(3)?,
                billing_state: row.get(4)?,
                observed_state: row.get(5)?,
                image_digest: row.get(6)?,
                last_verified_backup_at,
                backup_age_secs: last_verified_backup_at.map(|at| elapsed(now, at)),
                oldest_pending_job_age_secs: row.get::<_, Option<i64>>(8)?.map(|at| elapsed(now, at)),
                needs_review: row.get(9)?,
                cpu_seconds: row.get(10)?,
                r2_bytes: row.get(11)?,
                volume_used_pct: row.get(12)?,
                active: row.get(13)?,
                provisioning: row.get(14)?,
                suspended: row.get(15)?,
                writer_age_secs: elapsed(now, row.get(16)?),
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    tx.commit()?;
    let fleet = Fleet {
        active: workspaces.iter().filter(|w| w.active).count(),
        provisioning: workspaces.iter().filter(|w| w.active && w.provisioning).count(),
        suspended: workspaces.iter().filter(|w| w.suspended).count(),
        needs_review: workspaces.iter().filter(|w| w.needs_review).count(),
        http,
        oldest_unhandled_payment_job_age_secs: payment_since.map(|at| elapsed(now, at)),
        payment_reconciliation_lag_secs: reconcile_since.map(|at| elapsed(now, at)),
        control_db_backup_configured: backup_configured,
        control_db_last_backup_at: (latest > 0).then_some(latest),
    };
    let alerts = evaluate(&fleet, &workspaces, now);
    Ok(Snapshot { generated_at: now, fleet, workspaces, alerts })
}

fn evaluate(fleet: &Fleet, workspaces: &[Workspace], now: i64) -> Vec<Alert> {
    let mut alerts = Vec::new();
    if fleet.oldest_unhandled_payment_job_age_secs.is_some_and(|age| age > 300) {
        alerts.push(Alert { code: "payment_job_lag", workspace_id: None });
    }
    if fleet.control_db_backup_configured && fleet.control_db_last_backup_at.is_none_or(|at| elapsed(now, at) > 1800) {
        alerts.push(Alert { code: "control_db_backup_stale", workspace_id: None });
    }
    for workspace in workspaces {
        let mut alert = |code| alerts.push(Alert { code, workspace_id: Some(workspace.workspace_id.clone()) });
        if workspace.active
            && matches!(workspace.observed_state.as_str(), "ready" | "running")
            && workspace.backup_age_secs.unwrap_or(workspace.writer_age_secs) > 7200
        {
            alert("stale_verified_backup");
        }
        if workspace.volume_used_pct.is_some_and(|pct| pct > 80.0) {
            alert("volume_high");
        }
        if workspace.needs_review {
            alert("operator_review_required");
        }
    }
    alerts
}

#[cfg(test)]
mod tests;
