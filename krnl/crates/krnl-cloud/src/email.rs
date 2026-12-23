//! Customer notices in the SQLCipher control database.

mod resend;
mod worker;

#[cfg(test)]
pub(crate) mod tests;

use anyhow::Result;
use jiff::Timestamp;
use krnl_store::rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) use resend::Resend;
pub(crate) use worker::run;

const CUSTOMER_REPLY_TO: &str = "support@krnl.studio";
pub(crate) const TRIAL_NOTICE_SECS: i64 = 3 * 24 * 60 * 60;

// Older builds applied 009 without advancing user_version.
pub(crate) fn migrate(tx: &Transaction<'_>, sql: &str) -> Result<()> {
    let applied: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'email_outbox')",
        [],
        |row| row.get(0),
    )?;
    if !applied {
        tx.execute_batch(sql)?;
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
pub(crate) enum Notice {
    CompEnding {
        ends_at: i64,
    },
    OpenTrialEnding {
        ends_at: i64,
    },
    /// The Team seat that a Personal space came with has ended.
    SeatEnded {
        stays_until: i64,
    },
    Trial {
        charge_at: i64,
        cents: i64,
    },
    PaymentFailed {
        grace_end: i64,
    },
    PaymentDeadlineChanged {
        grace_end: i64,
    },
    Suspended {
        retention_deadline: i64,
        /// A trial with no card ran out. Nothing was ever paid.
        #[serde(default)]
        trial: bool,
    },
    /// The time after a Team seat ran out.
    SeatSpacePaused {
        retention_deadline: i64,
    },
    ExportReady {
        expires_at: i64,
    },
}

impl Notice {
    fn kind(&self) -> &'static str {
        match self {
            Self::CompEnding { .. } => "comp_ending",
            Self::OpenTrialEnding { .. } => "open_trial_ending",
            Self::Trial { .. } => "trial",
            Self::PaymentFailed { .. } => "payment_failed",
            Self::PaymentDeadlineChanged { .. } => "payment_deadline_changed",
            Self::SeatEnded { .. } => "seat_ended",
            Self::Suspended { .. } | Self::SeatSpacePaused { .. } => "suspended",
            Self::ExportReady { .. } => "export_ready",
        }
    }

    fn expires_at(&self) -> i64 {
        match *self {
            Self::CompEnding { ends_at } | Self::OpenTrialEnding { ends_at } => ends_at,
            Self::Trial { charge_at, .. } => charge_at,
            Self::PaymentFailed { grace_end } | Self::PaymentDeadlineChanged { grace_end } => grace_end,
            Self::SeatEnded { stays_until } => stays_until,
            Self::Suspended { retention_deadline, .. } | Self::SeatSpacePaused { retention_deadline } => {
                retention_deadline
            }
            Self::ExportReady { expires_at } => expires_at,
        }
    }

    fn render(&self, dashboard: &Url, workspace: &str, name: &str, from: &str, to: String) -> Result<Message> {
        let mut link = dashboard.clone();
        if matches!(self, Self::Trial { .. } | Self::PaymentFailed { .. } | Self::PaymentDeadlineChanged { .. }) {
            link.path_segments_mut().expect("dashboard URL has a host").pop_if_empty().extend([
                "workspaces",
                workspace,
                "billing-portal",
            ]);
        }
        let (subject, copy, action) = match *self {
            Self::CompEnding { ends_at } => (
                "Free access to your KRNL Cloud workspace is ending",
                format!(
                    "Free access to {name} ends on {}. We will suspend the workspace then. You can export your data now or start a subscription from the dashboard after suspension.",
                    date(ends_at)?
                ),
                "Open the dashboard",
            ),
            Self::OpenTrialEnding { ends_at } => (
                "Your KRNL Cloud trial ends soon",
                format!(
                    "The free trial of {name} ends on {}. The workspace pauses then and nobody can open it. We do not delete your data then: we keep it for 30 days after the workspace closes. To keep the workspace open, choose a plan in the dashboard. If you choose one before the trial ends, your first charge is not due until it does. If you do nothing, you are not charged.",
                    date(ends_at)?
                ),
                "Open the dashboard",
            ),
            Self::SeatEnded { stays_until } => (
                "Your Personal space on KRNL Cloud",
                format!(
                    "Your Personal space {name} came with your seat in a team, and you no longer have that seat. Nothing changes yet: the space stays open until {} and everything in it is yours. To keep it open after that, choose a plan in the dashboard. Your first charge is not due until then. You can also export your data from the dashboard. If you do nothing, you are not charged. The space pauses on that date, and we keep your data for 30 more days before we delete it.",
                    date(stays_until)?
                ),
                "Open the dashboard",
            ),
            Self::SeatSpacePaused { retention_deadline } => (
                "Your Personal space on KRNL Cloud is paused",
                format!(
                    "Your Personal space {name} came with a seat in a team that has ended, and it is now paused. Nothing is deleted yet. We keep your data until {}. Choose a plan in the dashboard before then and the space opens again as it was, at the same address. You can also export your data from the dashboard until then. After that date we delete the space and its data.",
                    date(retention_deadline)?
                ),
                "Open the dashboard",
            ),
            Self::Trial { charge_at, cents } => {
                let amount = format!("US${}.{:02}", cents / 100, cents % 100);
                (
                    "Your KRNL Cloud trial is ending",
                    format!(
                        "Your first charge for {name} is {amount} before tax and is due on {}. To cancel before the charge, open Manage billing for your workspace and cancel your subscription.",
                        date(charge_at)?
                    ),
                    "Manage billing",
                )
            }
            Self::PaymentFailed { grace_end } => {
                (
                    "Your KRNL Cloud payment failed",
                    format!(
                        "We could not collect your payment for {name}. Your payment grace period ends on {}. Open Manage billing for your workspace to update your payment method.",
                        date(grace_end)?
                    ),
                    "Manage billing",
                )
            }
            Self::PaymentDeadlineChanged { grace_end } => (
                "Your KRNL Cloud payment deadline has changed",
                format!(
                    "The payment grace period for {name} now ends on {}. This replaces the deadline in our earlier notice. Open Manage billing for your workspace to update your payment method.",
                    date(grace_end)?
                ),
                "Manage billing",
            ),
            Self::Suspended { retention_deadline, trial: true } => (
                "Your KRNL Cloud trial has ended",
                format!(
                    "The free trial of {name} has ended and the workspace is paused. Nothing is deleted yet. We keep your data until {}. Choose a plan in the dashboard before then and the workspace opens again as it was, at the same address. You can also export your data from the dashboard until then. After that date we delete the workspace and its data.",
                    date(retention_deadline)?
                ),
                "Open the dashboard",
            ),
            Self::Suspended { retention_deadline, trial: false } => (
                "Your KRNL Cloud workspace is suspended",
                format!(
                    "Your workspace {name} is suspended. We keep your data for 30 days after suspension, until {}. To recover access, open the dashboard and review your billing. For help recovering or exporting your data, contact support@krnl.studio before that date.",
                    date(retention_deadline)?
                ),
                "Open the dashboard",
            ),
            Self::ExportReady { expires_at } => (
                "Your KRNL Cloud export is ready",
                format!("Sign in to the dashboard to download your export for {name}. The download expires on {}, 24 hours after it was requested.", date(expires_at)?),
                "Open the dashboard",
            ),
        };
        let href = crate::escape_html(link.as_str()).replace('"', "&quot;");
        let text = format!("{copy}\n\n{action}\n{link}\n");
        let html = format!("<p>{}</p><p><a href=\"{href}\">{action}</a></p>", crate::escape_html(&copy));
        Ok(Message { from: from.into(), to: [to], subject, text, html, reply_to: CUSTOMER_REPLY_TO })
    }
}

#[derive(Serialize)]
struct Message {
    from: String,
    to: [String; 1],
    subject: &'static str,
    text: String,
    html: String,
    reply_to: &'static str,
}

fn invitation_payload(from: &str, to: &str, text: &str) -> Result<Zeroizing<Vec<u8>>> {
    // Escape directly into the protected buffer. Each chained replacement
    // would leave a separate copy of the invitation link in memory.
    let mut html = Zeroizing::new(String::with_capacity(text.len() * 5 + 11));
    html.push_str("<pre>");
    for ch in text.chars() {
        match ch {
            '&' => html.push_str("&amp;"),
            '<' => html.push_str("&lt;"),
            '>' => html.push_str("&gt;"),
            _ => html.push(ch),
        }
    }
    html.push_str("</pre>");
    let message = DirectMessage {
        from,
        to: [to],
        subject: "Join a KRNL Cloud workspace",
        text,
        html: &html,
        reply_to: Some(CUSTOMER_REPLY_TO),
    };
    let mut payload = Zeroizing::new(Vec::with_capacity(text.len() + html.len() + 512));
    serde_json::to_writer(&mut *payload, &message)?;
    Ok(payload)
}

/// The caller releases the reserved seat if delivery fails.
pub(crate) async fn send_invitation(sender: &Resend, key: &str, to: &str, text: &str) -> Result<()> {
    let payload = invitation_payload(&sender.from, to, text)?;
    sender
        .send_bytes(key, axum::body::Bytes::from_owner(payload))
        .await
        .map_err(|_| anyhow::anyhow!("invitation failed"))
}

#[derive(Serialize)]
struct DirectMessage<'a> {
    from: &'a str,
    to: [&'a str; 1],
    subject: &'a str,
    text: &'a str,
    html: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_to: Option<&'a str>,
}

/// Send one plain notice to the operator, not a customer. Nothing is queued: the caller keeps its own
/// state and calls again with the same `key` until it is accepted, so Resend sends it once.
pub(crate) async fn send_operator(sender: &Resend, key: &str, to: &str, subject: &str, text: &str) -> Result<()> {
    use resend::Sender as _;
    let html = format!("<pre>{}</pre>", crate::escape_html(text));
    let payload = serde_json::to_string(&DirectMessage {
        from: &sender.from,
        to: [to],
        subject,
        text,
        html: &html,
        reply_to: None,
    })?;
    sender.send(key, payload).await.map_err(|error| match error {
        resend::SendError::Http(status) => anyhow::anyhow!("Resend answered {}", status.as_u16()),
        resend::SendError::NotConnected => anyhow::anyhow!("Resend could not be reached"),
        resend::SendError::Transport => anyhow::anyhow!("the request to Resend failed"),
    })
}

pub(crate) fn date(seconds: i64) -> Result<String> {
    Ok(Timestamp::from_second(seconds)?.strftime("%d %B %Y at %H:%M:%S UTC").to_string())
}

pub(crate) fn enqueue(tx: &Transaction<'_>, workspace: &str, event_key: &str, notice: Notice, now: i64) -> Result<()> {
    tx.execute(
        "INSERT INTO email_outbox (id, workspace_id, kind, event_key, notice, run_after, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (workspace_id, kind, event_key) DO UPDATE
         SET notice = excluded.notice, expires_at = excluded.expires_at
         WHERE email_outbox.state = 'pending' AND email_outbox.first_attempt_at IS NULL
           AND excluded.kind IN ('trial', 'payment_failed') AND email_outbox.expires_at <> excluded.expires_at",
        params![
            Uuid::new_v4().to_string(),
            workspace,
            notice.kind(),
            event_key,
            serde_json::to_string(&notice)?,
            now,
            notice.expires_at(),
        ],
    )?;
    Ok(())
}

/// Say that the workspace is closed, and until when its data is kept.
pub(crate) fn enqueue_suspended(
    tx: &Transaction<'_>,
    workspace: &str,
    event_key: &str,
    retention_deadline: i64,
    now: i64,
) -> Result<()> {
    let state: String =
        tx.query_row("SELECT billing_state FROM workspaces WHERE id = ?1", [workspace], |row| row.get(0))?;
    let notice = match state.as_str() {
        "seat_ended" => Notice::SeatSpacePaused { retention_deadline },
        state => Notice::Suspended { retention_deadline, trial: state == "open_trial_ended" },
    };
    enqueue(tx, workspace, event_key, notice, now)
}

pub(crate) fn enqueue_payment_failure(
    tx: &Transaction<'_>,
    workspace: &str,
    attempt_id: &str,
    due: i64,
    grace_end: i64,
    now: i64,
) -> Result<()> {
    let cycle = format!("{attempt_id}:{due}");
    let needs_correction: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM email_outbox
         WHERE workspace_id = ?1 AND kind = 'payment_failed' AND event_key = ?2
           AND first_attempt_at IS NOT NULL AND expires_at <> ?3)",
        params![workspace, cycle, grace_end],
        |row| row.get(0),
    )?;
    if needs_correction {
        // The earlier payload may have reached the owner. Give the correction its own idempotency key.
        enqueue(tx, workspace, &format!("{cycle}:{grace_end}"), Notice::PaymentDeadlineChanged { grace_end }, now)
    } else {
        enqueue(tx, workspace, &cycle, Notice::PaymentFailed { grace_end }, now)
    }
}

pub(crate) fn supersede_stale_billing_notices(
    tx: &Transaction<'_>,
    workspace: &str,
    notice_id: Option<&str>,
) -> Result<usize> {
    Ok(tx.execute(
        "UPDATE email_outbox AS e SET state = 'superseded', payload = NULL, recipient = NULL,
            lease_token = NULL, lease_until = NULL
         WHERE e.workspace_id = ?1 AND (?2 IS NULL OR e.id = ?2)
           AND e.state IN ('pending', 'held') AND e.kind IN ('comp_ending', 'open_trial_ending', 'seat_ended', 'payment_failed', 'payment_deadline_changed', 'suspended')
           AND NOT EXISTS (
               SELECT 1 FROM workspaces w LEFT JOIN subscriptions s ON s.workspace_id = w.id AND s.current = 1
               WHERE w.id = e.workspace_id AND CASE e.kind
                   WHEN 'comp_ending' THEN w.billing_state = 'comp' AND w.access_state = 'active'
                       AND w.billing_access_until = e.expires_at
                   WHEN 'open_trial_ending' THEN w.billing_state = 'open_trial' AND w.access_state = 'active'
                       AND w.billing_access_until = e.expires_at
                   WHEN 'seat_ended' THEN w.billing_state = 'seat' AND w.billing_access_until = e.expires_at
                   WHEN 'suspended' THEN w.access_state = 'suspended' AND w.suspended_at IS NOT NULL
                       AND w.retention_deadline = e.expires_at
                   ELSE w.billing_state = 'past_due' AND w.access_state = 'active'
                       AND s.grace_end = e.expires_at
                       AND e.event_key = s.attempt_id || ':' || s.grace_due
                           || CASE e.kind WHEN 'payment_deadline_changed' THEN ':' || s.grace_end ELSE '' END
               END
           )",
        params![workspace, notice_id],
    )?)
}

pub(crate) fn withdraw_trial(tx: &Transaction<'_>, workspace: &str, attempt_id: &str, now: i64) -> Result<()> {
    // A reminder that has never been attempted can be queued again if the owner reverses cancellation.
    tx.execute(
        "DELETE FROM email_outbox WHERE workspace_id = ?1 AND event_key = ?2 AND kind = 'trial'
         AND state = 'pending' AND first_attempt_at IS NULL",
        params![workspace, attempt_id],
    )?;
    tx.execute(
        "UPDATE email_outbox SET expires_at = min(expires_at, ?3)
         WHERE workspace_id = ?1 AND event_key = ?2 AND kind = 'trial' AND state = 'pending'",
        params![workspace, attempt_id, now],
    )?;
    Ok(())
}

// Call in the transaction that publishes the finished export. The export ID is an
// internal deduplication key. Only the dashboard URL appears in the email.
pub(crate) fn enqueue_export_ready(
    tx: &Transaction<'_>,
    workspace: &str,
    export_id: &str,
    ready_at: i64,
    expires_at: i64,
) -> Result<()> {
    enqueue(tx, workspace, export_id, Notice::ExportReady { expires_at }, ready_at)
}
