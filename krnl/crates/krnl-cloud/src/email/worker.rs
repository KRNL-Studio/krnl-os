use std::time::Duration;

use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use url::Url;
use uuid::Uuid;

use super::resend::{SendError, Sender};
use super::{supersede_stale_billing_notices, Notice, Resend};
use crate::db::ControlDb;

const LEASE_SECS: i64 = 90;
// Resend keeps idempotency keys for 24 hours. Leave a margin for in-flight requests.
pub(super) const RETRY_WINDOW_SECS: i64 = 23 * 60 * 60;

struct Delivery {
    id: String,
    token: String,
    payload: String,
    attempts: u32,
    had_uncertain_attempt: bool,
}

fn claim(conn: &mut Connection, dashboard: &Url, from: &str, now: i64) -> Result<Option<Delivery>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "UPDATE email_outbox SET state = 'expired', payload = NULL, recipient = NULL,
            lease_token = NULL, lease_until = NULL
         WHERE state = 'pending' AND expires_at <= ?1 AND coalesce(lease_until, 0) <= ?1",
        [now],
    )?;
    let held = tx.execute(
        "UPDATE email_outbox SET state = 'held', payload = NULL, recipient = NULL,
            lease_token = NULL, lease_until = NULL
         WHERE state = 'pending' AND coalesce(lease_until, 0) <= ?1 AND (
             uncertain_since <= ?2 OR recipient IS NOT NULL AND recipient IS NOT (
                 SELECT a.verified_email FROM workspaces w JOIN accounts a ON a.id = w.owner_id
                 WHERE w.id = email_outbox.workspace_id
             )
         )",
        [now, now - RETRY_WINDOW_SECS],
    )?;
    if held != 0 {
        tracing::warn!(count = held, "customer email held after retry window expired or verified recipient changed");
    }

    loop {
        let row = tx
            .query_row(
                "SELECT e.id, e.workspace_id, w.display_name, e.notice, a.verified_email,
                        e.payload, e.attempts, e.uncertain_since IS NOT NULL
             FROM email_outbox e JOIN workspaces w ON w.id = e.workspace_id
             JOIN accounts a ON a.id = w.owner_id
             WHERE e.state = 'pending' AND e.run_after <= ?1 AND coalesce(e.lease_until, 0) <= ?1
               AND w.access_state NOT IN ('deleting', 'deleted') AND a.verified_email IS NOT NULL
             ORDER BY e.run_after, e.id LIMIT 1",
                [now],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, u32>(6)?,
                        row.get::<_, bool>(7)?,
                    ))
                },
            )
            .optional()?;
        let Some((id, workspace, name, notice, recipient, payload, attempts, had_uncertain_attempt)) = row else {
            tx.commit()?;
            return Ok(None);
        };
        if supersede_stale_billing_notices(&tx, &workspace, Some(&id))? != 0 {
            continue;
        }
        let payload = match payload {
            Some(payload) => payload,
            None => serde_json::to_string(&serde_json::from_str::<Notice>(&notice)?.render(
                dashboard,
                &workspace,
                &name,
                from,
                recipient.clone(),
            )?)?,
        };
        let token = Uuid::new_v4().to_string();
        // A process exit during delivery leaves the outcome uncertain.
        tx.execute(
            "UPDATE email_outbox SET lease_token = ?2, lease_until = ?3, payload = ?4, recipient = ?5,
                first_attempt_at = coalesce(first_attempt_at, ?6), uncertain_since = coalesce(uncertain_since, ?6)
             WHERE id = ?1",
            params![id, token, now + LEASE_SECS, payload, recipient, now],
        )?;
        tx.commit()?;
        return Ok(Some(Delivery { id, token, payload, attempts, had_uncertain_attempt }));
    }
}

pub(crate) async fn run(db: ControlDb, dashboard: Url, sender: Resend) {
    loop {
        match tick(&db, &dashboard, &sender.from, &sender, crate::now).await {
            Ok(true) => continue,
            Ok(false) => (),
            Err(_) => tracing::error!("customer email outbox operation failed"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

pub(super) async fn tick(
    db: &ControlDb,
    dashboard: &Url,
    from: &str,
    sender: &dyn Sender,
    clock: impl Fn() -> i64 + Copy + Send + 'static,
) -> Result<bool> {
    let dashboard = dashboard.clone();
    let from = from.to_owned();
    let Some(Delivery { id, token, payload, attempts, had_uncertain_attempt }) =
        db.run(move |conn| claim(conn, &dashboard, &from, clock())).await?
    else {
        return Ok(false);
    };
    let result = sender.send(&id, payload).await;
    let status = match &result {
        Err(SendError::Http(status)) => Some(status.as_u16()),
        _ => None,
    };
    if result.is_err() {
        tracing::warn!(email_id = id, http_status = status, "customer email send failed");
    }
    db.run(move |conn| {
        let now = clock();
        match result {
            Ok(()) => {
                conn.execute(
                    "UPDATE email_outbox SET state = 'sent', sent_at = ?3, lease_token = NULL, lease_until = NULL,
                        payload = NULL, recipient = NULL, uncertain_since = NULL
                     WHERE id = ?1 AND lease_token = ?2",
                    params![id, token, now],
                )?;
            }
            Err(error) => {
                let delay = (30 * (1_i64 << attempts.min(7))).min(3600);
                let clear_attempt = error.definitely_rejected() && !had_uncertain_attempt;
                conn.execute(
                    "UPDATE email_outbox SET run_after = ?3, attempts = attempts + 1,
                        lease_token = NULL, lease_until = NULL,
                        uncertain_since = CASE WHEN ?4 THEN NULL ELSE uncertain_since END,
                        payload = CASE WHEN ?4 THEN NULL ELSE payload END,
                        recipient = CASE WHEN ?4 THEN NULL ELSE recipient END
                     WHERE id = ?1 AND lease_token = ?2",
                    params![id, token, now + delay, clear_attempt],
                )?;
            }
        }
        Ok(())
    })
    .await?;
    Ok(true)
}
