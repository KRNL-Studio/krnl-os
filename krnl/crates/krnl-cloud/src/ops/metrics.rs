use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

use anyhow::Result;
use axum::http::StatusCode;
use krnl_store::rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::billing::queue::SUBSCRIPTION_PENDING_SINCE;

#[derive(Default, Deserialize)]
pub(super) struct WorkspaceTelemetry {
    pub writer_active: Option<bool>,
    #[serde(skip)]
    writer_active_at: Option<i64>,
    pub volume_used_pct: Option<f64>,
    #[serde(skip)]
    volume_used_pct_at: Option<i64>,
    pub cpu_seconds: Option<f64>,
    #[serde(skip)]
    cpu_seconds_at: Option<i64>,
    pub r2_bytes: Option<u64>,
    #[serde(skip)]
    r2_bytes_at: Option<i64>,
    pub observed_at: Option<i64>,
}

fn merge_field<T>(slot: &mut Option<T>, slot_at: &mut Option<i64>, value: Option<T>, reported_at: Option<i64>) {
    if let Some(value) = value {
        if slot.is_none() || reported_at >= *slot_at {
            *slot = Some(value);
            *slot_at = reported_at;
        }
    }
}

impl WorkspaceTelemetry {
    pub(super) fn record(&mut self, report: Self) {
        let at = report.observed_at;
        merge_field(&mut self.writer_active, &mut self.writer_active_at, report.writer_active, at);
        merge_field(&mut self.volume_used_pct, &mut self.volume_used_pct_at, report.volume_used_pct, at);
        merge_field(&mut self.cpu_seconds, &mut self.cpu_seconds_at, report.cpu_seconds, at);
        merge_field(&mut self.r2_bytes, &mut self.r2_bytes_at, report.r2_bytes, at);
        if at > self.observed_at {
            self.observed_at = at;
        }
    }
}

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
    writer_active: bool,
    observed_at: Option<i64>,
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

impl Snapshot {
    /// One line per alert, sorted, naming the workspace by its slug where it has one.
    pub(super) fn alert_lines(&self) -> Vec<String> {
        let mut lines: Vec<String> = self
            .alerts
            .iter()
            .map(|alert| match &alert.workspace_id {
                None => alert.code.to_owned(),
                Some(id) => {
                    let slug = self.workspaces.iter().find(|w| &w.workspace_id == id).and_then(|w| w.slug.as_deref());
                    match slug {
                        Some(slug) => format!("{} on {slug} ({id})", alert.code),
                        None => format!("{} on {id}", alert.code),
                    }
                }
            })
            .collect();
        lines.sort();
        lines.dedup();
        lines
    }
}

// Healthy checkout polls age from their next due time. Failed polls and
// webhooks use the original checkout or receipt time across retries.
fn job_ages() -> String {
    format!("
    WITH pending AS (
        SELECT j.action, j.workspace_id, j.attempts,
               CASE
                   WHEN j.action = 'subscription' THEN {SUBSCRIPTION_PENDING_SINCE}
                   WHEN j.action = 'checkout' AND j.attempts > 0 THEN min(coalesce(c.created_at, j.run_after), j.run_after)
                   ELSE coalesce(i.received_at, j.run_after)
               END AS pending_since
          FROM jobs j
          LEFT JOIN webhook_inbox i ON j.action = 'webhook'
               AND i.environment = j.environment AND i.delivery_id = j.reference
          LEFT JOIN checkout_attempts c ON j.action = 'checkout'
               AND c.environment = j.environment AND c.id = j.reference
         WHERE j.run_after <= ?1 OR (j.action <> 'provision' AND j.attempts > 0)
    )")
}

fn elapsed(now: i64, since: i64) -> i64 {
    now.saturating_sub(since).max(0)
}

pub(super) fn snapshot(
    conn: &Connection,
    now: i64,
    http: Option<HttpMetrics>,
    backup_configured: bool,
    latest: i64,
    telemetry: &HashMap<String, WorkspaceTelemetry>,
) -> Result<Snapshot> {
    let tx = conn.unchecked_transaction()?;
    let job_ages = job_ages();
    let (payment_since, reconcile_since, payment_job_lag): (Option<i64>, Option<i64>, bool) = tx.query_row(
        &format!(
            "{job_ages} SELECT min(pending_since),
                min(CASE WHEN action = 'subscription' THEN pending_since END),
                coalesce(max(pending_since < ?1 - 300 OR
                    (action = 'checkout' AND attempts = 0 AND pending_since = ?1 - 300)), 0)
             FROM pending WHERE action <> 'provision' AND pending_since <= ?1"
        ),
        [now],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let workspaces = tx
        .prepare(&format!(
            "{job_ages}
            SELECT w.id, w.slug, w.plan, w.access_state, w.billing_state, w.observed_state,
                   r.installed_image_digest, r.last_verified_backup_at,
                   p.oldest,
                   r.provision_review IS NOT NULL OR EXISTS (
                       SELECT 1 FROM checkout_attempts c JOIN billing_review b ON b.attempt_id = c.id
                        WHERE c.workspace_id = w.id AND b.environment = c.environment
                   ),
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
             ORDER BY w.id"
        ))?
        .query_map([now], |row| {
            let workspace_id: String = row.get(0)?;
            let observed_state: String = row.get(5)?;
            let telemetry = telemetry.get(&workspace_id);
            let writer_active = telemetry
                .and_then(|report| report.writer_active)
                .unwrap_or(matches!(observed_state.as_str(), "ready" | "running"));
            let last_verified_backup_at = row.get(7)?;
            Ok(Workspace {
                workspace_id,
                slug: row.get(1)?,
                plan: row.get(2)?,
                access_state: row.get(3)?,
                billing_state: row.get(4)?,
                observed_state,
                image_digest: row.get(6)?,
                last_verified_backup_at,
                backup_age_secs: last_verified_backup_at.map(|at| elapsed(now, at)),
                oldest_pending_job_age_secs: row.get::<_, Option<i64>>(8)?.map(|at| elapsed(now, at)),
                needs_review: row.get(9)?,
                cpu_seconds: telemetry.and_then(|report| report.cpu_seconds),
                r2_bytes: telemetry.and_then(|report| report.r2_bytes),
                volume_used_pct: telemetry.and_then(|report| report.volume_used_pct),
                writer_active,
                observed_at: telemetry.and_then(|report| report.observed_at),
                active: row.get(10)?,
                provisioning: row.get(11)?,
                suspended: row.get(12)?,
                writer_age_secs: elapsed(now, row.get(13)?),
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
    let alerts = evaluate(&fleet, &workspaces, now, payment_job_lag);
    Ok(Snapshot { generated_at: now, fleet, workspaces, alerts })
}

fn evaluate(fleet: &Fleet, workspaces: &[Workspace], now: i64, payment_job_lag: bool) -> Vec<Alert> {
    let mut alerts = Vec::new();
    if payment_job_lag {
        alerts.push(Alert { code: "payment_job_lag", workspace_id: None });
    }
    if fleet.control_db_backup_configured && fleet.control_db_last_backup_at.is_none_or(|at| elapsed(now, at) > 1800) {
        alerts.push(Alert { code: "control_db_backup_stale", workspace_id: None });
    }
    for workspace in workspaces {
        let mut alert = |code| alerts.push(Alert { code, workspace_id: Some(workspace.workspace_id.clone()) });
        if workspace.active
            && workspace.writer_active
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
