//! Operator alerts by email: the alerts `GET /api/operator/ops` reports, sent to one address when the
//! list changes, again each day while it stays the same, and once more when it clears.

use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use super::metrics;
use crate::db::ControlDb;
use crate::email::{send_operator, Resend};

const CHECK_EVERY: Duration = Duration::from_secs(60);
pub(super) const REMIND_AFTER_SECS: i64 = 24 * 60 * 60;

pub(crate) struct Alerting {
    to: String,
    sender: Resend,
}

impl Alerting {
    pub(super) fn read(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let to = get("KRNL_CLOUD_ALERT_EMAIL")?;
        let to = to.trim();
        if to.is_empty() {
            return None;
        }
        let Some(to) = crate::invites::normalise_email(to) else {
            tracing::warn!("operator alerts are off because KRNL_CLOUD_ALERT_EMAIL is not an email address");
            return None;
        };
        let Some(sender) = Resend::read(&get) else {
            tracing::warn!("operator alerts are off until Resend is configured");
            return None;
        };
        Some(Self { to, sender })
    }

    #[cfg(test)]
    pub(super) fn for_test(to: &str, sender: Resend) -> Self {
        Self { to: to.into(), sender }
    }
}

/// What the evidence a tick reads from: the same inputs as the operator status route.
#[derive(Clone)]
pub(super) struct Evidence {
    pub backup_configured: bool,
    pub latest_backup: Arc<AtomicI64>,
    pub telemetry: Arc<RwLock<HashMap<String, metrics::WorkspaceTelemetry>>>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Notice {
    Raised(Vec<String>),
    Reminder(Vec<String>),
    Cleared,
}

impl Notice {
    fn subject(&self) -> String {
        let count = |lines: &[String]| {
            if lines.len() == 1 {
                "1 operator alert".to_owned()
            } else {
                format!("{} operator alerts", lines.len())
            }
        };
        match self {
            Self::Raised(lines) => format!("KRNL Cloud: {}", count(lines)),
            Self::Reminder(lines) => format!("KRNL Cloud: {} still open", count(lines)),
            Self::Cleared => "KRNL Cloud: operator alerts cleared".to_owned(),
        }
    }

    fn text(&self) -> String {
        match self {
            Self::Raised(lines) | Self::Reminder(lines) => {
                let list: String = lines.iter().map(|line| format!("- {line}\n")).collect();
                format!(
                    "KRNL Cloud reports these operator alerts:\n\n{list}\nRun `krnl-cloud ops-status`, or call GET /api/operator/ops with the operator token, for the details. docs/cloud.md says what each alert means.\n\nYou will get another email when this list changes, and a reminder every 24 hours while it stays open.\n"
                )
            }
            Self::Cleared => "Every KRNL Cloud operator alert has cleared.\n".to_owned(),
        }
    }
}

/// Decide what, if anything, to send, from the alerts last sent (and when) and the alerts now.
pub(super) fn decide(previous: Option<(&[String], i64)>, current: &[String], now: i64) -> Option<Notice> {
    let (sent, sent_at) = previous.unwrap_or((&[], 0));
    if sent != current {
        return Some(if current.is_empty() { Notice::Cleared } else { Notice::Raised(current.to_vec()) });
    }
    (!current.is_empty() && now.saturating_sub(sent_at) >= REMIND_AFTER_SECS)
        .then(|| Notice::Reminder(current.to_vec()))
}

fn read_previous(conn: &Connection) -> Result<Option<(Vec<String>, i64)>> {
    let row: Option<(String, i64)> = conn
        .query_row("SELECT alerts, sent_at FROM ops_alert_notices WHERE id = 1", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    Ok(row.map(|(alerts, sent_at)| (alerts.lines().map(str::to_owned).collect(), sent_at)))
}

/// One check: read the alerts, send a notice if one is due, and record it once Resend accepts it.
/// The answer is the notice sent, if any.
pub(super) async fn tick(db: &ControlDb, evidence: &Evidence, alerting: &Alerting, now: i64) -> Result<Option<Notice>> {
    let evidence = evidence.clone();
    let (previous, current) = db
        .run(move |conn| {
            let telemetry =
                evidence.telemetry.read().map_err(|_| anyhow::anyhow!("workspace telemetry lock failed"))?;
            let latest = evidence.latest_backup.load(Ordering::Relaxed);
            let snapshot = metrics::snapshot(conn, now, None, evidence.backup_configured, latest, &telemetry)?;
            Ok((read_previous(conn)?, snapshot.alert_lines()))
        })
        .await?;
    let Some(notice) = decide(previous.as_ref().map(|(lines, at)| (lines.as_slice(), *at)), &current, now) else {
        return Ok(None);
    };
    // The same notice keeps the same key until it is recorded, so a retry after an uncertain send is
    // not delivered twice.
    let sent_at = previous.as_ref().map_or(0, |(_, at)| *at);
    let joined = current.join("\n");
    let key = hex::encode(Sha256::digest(format!("ops-alert\n{sent_at}\n{:?}\n{joined}", notice.subject())));
    send_operator(&alerting.sender, &key, &alerting.to, &notice.subject(), &notice.text()).await?;
    db.run(move |conn| {
        conn.execute(
            "INSERT INTO ops_alert_notices (id, alerts, sent_at) VALUES (1, ?1, ?2)
             ON CONFLICT (id) DO UPDATE SET alerts = excluded.alerts, sent_at = excluded.sent_at",
            params![joined, now],
        )?;
        Ok(())
    })
    .await?;
    tracing::info!(alerts = current.len(), "operator alert email sent");
    Ok(Some(notice))
}

pub(super) async fn run(db: ControlDb, evidence: Evidence, alerting: Alerting) {
    loop {
        // Wait first, so a restart does not race the backup worker's first upload into a stale alert.
        tokio::time::sleep(CHECK_EVERY).await;
        if let Err(error) = tick(&db, &evidence, &alerting, crate::now()).await {
            tracing::warn!("operator alert check failed: {error:#}");
        }
    }
}

#[cfg(test)]
mod tests;
