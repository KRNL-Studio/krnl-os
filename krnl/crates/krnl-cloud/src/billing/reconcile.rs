use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Transaction};
use uuid::Uuid;

use super::checkout::{self, Attempt, CLOCK_SKEW, SESSION_TTL};
use super::dodo::{Payment, Refund, Status, Subscription};
use super::queue::{enqueue, Job};
use super::{valid_id, Billing, Event, DAY};
use crate::db::ControlDb;
use crate::email::{self, Notice, TRIAL_NOTICE_SECS};
use crate::lifecycle;
use crate::policy::{FAILED_PAYMENT_READ_ONLY_AFTER_DAYS, SUSPENDED_DATA_RETENTION_DAYS};

pub(super) enum Work {
    Retry,
    Done(&'static str),
    CheckoutOpen(i64),
    LostCheckoutSubscriptionScanned { next_page: Option<u64>, matched: Option<String>, retry: bool },
    LostCheckoutScanned(Option<u64>),
    CheckoutConflict(String, Vec<String>),
    UnlinkedPayment { reference: String, session: Option<String>, metadata: super::Metadata },
    Subscription(Box<Verification>),
    Refund(Box<(Refund, Payment)>),
}

pub(super) enum Outcome {
    Retry,
    Done(&'static str),
    At(i64),
}

pub(super) type Revocation = (String, i64);

pub(super) struct Verification {
    attempt: Attempt,
    subscription: Subscription,
    payments: Vec<Payment>,
    event: Option<Event>,
}

const QUARANTINED: Work = Work::Done("quarantined");
const IGNORED: Work = Work::Done("ignored");
const RENEWAL_POLL: i64 = 15 * 60;
const RENEWAL_WINDOW: i64 = 2 * 60 * 60;

pub(super) async fn fetch(db: &ControlDb, billing: &Billing, job: &Job, now: i64) -> Result<Work> {
    let env = billing.environment;
    match job.action.as_str() {
        "checkout" => {
            let id = job.reference.clone();
            let attempt = db.run(move |conn| checkout::recovery_attempt(conn, env, &id)).await?;
            let Some(attempt) = attempt else { return Ok(IGNORED) };
            if job.workspace.as_deref() != Some(&attempt.workspace) || job.generation != Some(attempt.generation) {
                return Ok(QUARANTINED);
            }
            recover_checkout(db, billing, attempt, now).await
        }
        "subscription" => verify_subscription(db, billing, &job.reference, None, None).await,
        "webhook" => {
            let id = job.reference.clone();
            let event = db
                .run(move |conn| {
                    let json: String = conn.query_row(
                        "SELECT details FROM webhook_inbox WHERE environment = ?1 AND delivery_id = ?2",
                        params![env, id],
                        |row| row.get(0),
                    )?;
                    Ok(serde_json::from_str(&json)?)
                })
                .await?;
            verify_event(db, billing, job, event).await
        }
        _ => unreachable!("only billing jobs can be leased"),
    }
}

async fn recover_checkout(db: &ControlDb, billing: &Billing, attempt: Attempt, now: i64) -> Result<Work> {
    let provider = &billing.provider;
    let Some(id) = &attempt.session else {
        // There is no documented lookup for an unknown checkout session ID. Once a subscription
        // exists, use the exact metadata and its attributed checkout payment to recover it.
        if attempt.subscription_scan_page.is_some() {
            let batch = attempt.scan_subscriptions(billing).await?;
            let mut matches: Vec<String> = attempt
                .subscription_scan_match
                .iter()
                .cloned()
                .chain(batch.subscriptions.into_iter().map(|sub| sub.subscription_id))
                .collect();
            matches.sort_unstable();
            matches.dedup();
            if matches.len() > 1 {
                return Ok(Work::CheckoutConflict(attempt.id, matches));
            }
            if let Some(next_page) = batch.next_page {
                return Ok(Work::LostCheckoutSubscriptionScanned {
                    next_page: Some(next_page),
                    matched: matches.into_iter().next(),
                    retry: false,
                });
            }
            if let [matched] = matches.as_slice() {
                return verify_subscription(db, billing, matched, None, None).await;
            }
            return if now >= attempt.payment_scan_end() {
                Ok(Work::LostCheckoutSubscriptionScanned { next_page: None, matched: None, retry: false })
            } else {
                Ok(Work::LostCheckoutSubscriptionScanned { next_page: Some(0), matched: None, retry: true })
            };
        }
        let page = attempt.scan_payments(billing).await?;
        if let Some(subscription) = page.payments.iter().find_map(|payment| payment.subscription_id.as_deref()) {
            return verify_subscription(db, billing, subscription, None, None).await;
        }
        if let Some(paid) = page.payments.iter().find(|p| p.status.as_deref() == Some("succeeded")) {
            return Ok(Work::UnlinkedPayment {
                reference: paid.payment_id.clone().filter(|id| valid_id(id)).unwrap_or_else(|| attempt.id.clone()),
                session: None,
                metadata: attempt.metadata(),
            });
        }
        return if page.payments.iter().all(|payment| payment.failed_without_subscription()) {
            Ok(Work::LostCheckoutScanned(page.next_page))
        } else {
            Ok(Work::Retry)
        };
    };
    let checkout = provider.checkout(id).await?;
    if &checkout.id != id {
        return Ok(QUARANTINED);
    }
    if let Some(payment_id) = &checkout.payment_id {
        if !valid_id(payment_id) {
            return Ok(QUARANTINED);
        }
        let payment = provider.payment(payment_id).await?;
        if &payment.payment_id != payment_id || payment.checkout_session_id.as_deref() != Some(id) {
            return Ok(QUARANTINED);
        }
        if let Some(subscription) = payment.subscription_id.clone() {
            return verify_subscription(db, billing, &subscription, Some(payment), None).await;
        }
        if payment.status.as_deref() == Some("succeeded") {
            return Ok(unlinked_payment(payment));
        }
        if !matches!(payment.status.as_deref(), Some("failed" | "cancelled")) {
            return Ok(Work::Retry);
        }
    }
    let expires = checkout.created_at.as_second() + SESSION_TTL;
    match checkout.payment_status.as_deref() {
        None | Some("failed" | "cancelled") => Ok(Work::CheckoutOpen(expires)),
        _ => Ok(Work::Retry),
    }
}

async fn verify_event(db: &ControlDb, billing: &Billing, job: &Job, event: Event) -> Result<Work> {
    let provider = &billing.provider;
    if matches!(event.kind.as_str(), "refund.succeeded" | "refund.failed") {
        let (Some(refund_id), Some(payment_id)) = (&event.refund, &event.payment) else { return Ok(QUARANTINED) };
        if !valid_id(refund_id) || !valid_id(payment_id) {
            return Ok(QUARANTINED);
        }
        // Refund and payment records can become visible at different times.
        let (Ok(refund), Ok(payment)) = tokio::join!(provider.refund(refund_id), provider.payment(payment_id)) else {
            return Ok(Work::Retry);
        };
        if &refund.refund_id != refund_id
            || &refund.payment_id != payment_id
            || &payment.payment_id != payment_id
            || refund.customer.customer_id != payment.customer.customer_id
            || event.customer.as_ref().is_some_and(|id| id != &payment.customer.customer_id)
            || event.subscription.as_ref().is_some_and(|id| payment.subscription_id.as_ref() != Some(id))
        {
            return Ok(QUARANTINED);
        }
        return Ok(Work::Refund(Box::new((refund, payment))));
    }
    let payment = match event.kind.as_str() {
        "payment.succeeded" | "payment.failed" => {
            let Some(id) = event.payment.as_deref().filter(|id| valid_id(id)) else { return Ok(QUARANTINED) };
            let payment = provider.payment(id).await?;
            if payment.payment_id != id {
                return Ok(QUARANTINED);
            }
            Some(payment)
        }
        "subscription.active"
        | "subscription.renewed"
        | "subscription.past_due"
        | "subscription.on_hold"
        | "subscription.paused"
        | "subscription.cancelled"
        | "subscription.expired"
        | "subscription.failed"
        | "subscription.updated"
        | "subscription.plan_changed"
        | "subscription.unpaused"
        | "subscription.update_payment_method" => None,
        _ => return Ok(IGNORED),
    };
    let subscription = event.subscription.clone().or_else(|| payment.as_ref()?.subscription_id.clone());
    let Some(subscription) = subscription else {
        return Ok(payment.filter(|p| p.status.as_deref() == Some("succeeded")).map_or(QUARANTINED, unlinked_payment));
    };
    verify_subscription(db, billing, &subscription, payment, Some((event, job))).await
}

fn unlinked_payment(payment: Payment) -> Work {
    Work::UnlinkedPayment {
        reference: payment.payment_id,
        session: payment.checkout_session_id,
        metadata: payment.metadata,
    }
}

async fn verify_subscription(
    db: &ControlDb,
    billing: &Billing,
    id: &str,
    payment: Option<Payment>,
    event: Option<(Event, &Job)>,
) -> Result<Work> {
    if !valid_id(id) {
        return Ok(QUARANTINED);
    }
    let provider = &billing.provider;
    let sub = provider.subscription(id).await?;
    let customer = &sub.customer.customer_id;
    let metadata = &sub.reference.metadata;
    if sub.reference.subscription_id != id
        || !valid_id(customer)
        || payment.as_ref().is_some_and(|p| !p.belongs_to(&sub))
        || event.as_ref().is_some_and(|(event, _)| {
            event.customer.as_ref().is_some_and(|id| id != customer)
                || event.product.as_ref().is_some_and(|id| id != &sub.product_id)
                || event.quantity.is_some_and(|qty| qty != sub.quantity)
                || !metadata_agrees(&event.metadata, metadata)
        })
    {
        return Ok(QUARANTINED);
    }
    let env = billing.environment;
    let Some(attempt_id) = metadata.checkout_attempt_id.clone() else { return Ok(QUARANTINED) };
    let Some(attempt) = db.run(move |conn| checkout::attempt(conn, env, &attempt_id)).await? else {
        return Ok(QUARANTINED);
    };
    if !metadata.matches(&attempt.workspace, &attempt.id)
        || attempt.customer.as_ref().is_some_and(|expected| expected != customer)
        || attempt.product != sub.product_id
        || attempt.quantity != sub.quantity
        || sub.payment_frequency_count != 1
        || sub.payment_frequency_interval != "Month"
        || (sub.trial_period_days != 0 && sub.trial_period_days != attempt.trial_days)
        || sub.created_at.as_second() < attempt.created_at - CLOCK_SKEW
    {
        return Ok(QUARANTINED);
    }
    let workspace_id = attempt.workspace.clone();
    let webhook = event.as_ref().map(|(_, job)| (job.id, job.token.clone()));
    let reference = id.to_owned();
    let attempt_id = attempt.id.clone();
    let access = db
        .run(move |conn| {
            if let Some((id, token)) = webhook {
                // Once verified, a retry only holds retention for this workspace.
                conn.execute(
                    "UPDATE jobs SET workspace_id = ?2, generation = (SELECT generation FROM workspaces WHERE id = ?2)
                     WHERE id = ?1 AND lease_token = ?3",
                    params![id, workspace_id, token],
                )?;
            }
            let access: String =
                conn.query_row("SELECT access_state FROM workspaces WHERE id = ?1", [&workspace_id], |row| row.get(0))?;
            if access == "reservation_expired" {
                // Keep the provider reference even if cancelling future charges needs a retry.
                review(conn, env, "cancelled_reservation", &reference, &attempt_id)?;
            }
            Ok(access)
        })
        .await?;
    if matches!(access.as_str(), "deleting" | "deleted" | "reservation_expired") {
        // A subscription can become visible after a checkout was abandoned. Handle the
        // provider cancellation without passing through entitlement or provisioning.
        billing.cancel_subscription(&attempt.workspace, id).await?;
        return Ok(Work::Done(if access == "reservation_expired" {
            "refund_review"
        } else {
            "cancelled_for_deletion"
        }));
    }
    if attempt.session.is_none() && attempt.state == "open" && event.is_some() {
        let mut matches = Vec::new();
        let mut page = 0;
        loop {
            let batch = provider
                .find_subscriptions(
                    attempt.created_at - CLOCK_SKEW,
                    &attempt.product,
                    Some(&sub.customer.customer_id),
                    &attempt.metadata(),
                    page,
                )
                .await?;
            matches.extend(batch.subscriptions.into_iter().map(|sub| sub.subscription_id));
            matches.sort_unstable();
            matches.dedup();
            if matches.len() > 1 {
                break;
            }
            let Some(next) = batch.next_page else { break };
            page = next;
        }
        match matches.as_slice() {
            [] => return Ok(Work::Retry),
            [matched] if matched == id => (),
            [_] => return Ok(QUARANTINED),
            _ => return Ok(Work::CheckoutConflict(attempt.id, matches)),
        }
    }
    let mut payments = provider.payments(id).await?;
    payments.retain(|p| valid_id(&p.payment_id) && p.belongs_to(&sub));
    if let Some(payment) = payment {
        payments.retain(|listed| listed.payment_id != payment.payment_id);
        payments.push(payment);
    }
    Ok(Work::Subscription(Box::new(Verification {
        attempt,
        subscription: sub,
        payments,
        event: event.map(|(event, _)| event),
    })))
}

fn metadata_agrees(event: &super::Metadata, verified: &super::Metadata) -> bool {
    event.workspace_id.as_ref().is_none_or(|value| verified.workspace_id.as_ref() == Some(value))
        && event.checkout_attempt_id.as_ref().is_none_or(|value| verified.checkout_attempt_id.as_ref() == Some(value))
}

pub(super) fn apply(
    conn: &Transaction<'_>,
    env: &str,
    job: &Job,
    work: Work,
    now: i64,
    revocation: &mut Option<Revocation>,
) -> Result<Outcome> {
    let result = match work {
        Work::Retry => Outcome::Retry,
        Work::Done("quarantined") if job.action == "subscription" => Outcome::Retry,
        Work::Done(result) => Outcome::Done(result),
        Work::CheckoutOpen(expires) if now < expires => Outcome::At((now + 300).min(expires)),
        Work::CheckoutOpen(_) => {
            let Some(attempt) = checkout::attempt(conn, env, &job.reference)? else {
                return Ok(Outcome::Done("ignored"));
            };
            close_attempt(conn, &attempt.id)?;
            Outcome::Done("expired")
        }
        Work::LostCheckoutSubscriptionScanned { next_page, matched, retry } => {
            let Some(attempt) = checkout::recovery_attempt(conn, env, &job.reference)? else {
                return Ok(Outcome::Done("ignored"));
            };
            if attempt.session.is_some() {
                Outcome::At(now)
            } else {
                attempt.set_subscription_scan(conn, next_page, matched.as_deref())?;
                if retry {
                    Outcome::Retry
                } else {
                    Outcome::At(now)
                }
            }
        }
        Work::LostCheckoutScanned(next_page) => {
            let Some(attempt) = checkout::recovery_attempt(conn, env, &job.reference)? else {
                return Ok(Outcome::Done("ignored"));
            };
            if attempt.session.is_some() {
                Outcome::At(now)
            } else if let Some(next_page) = next_page {
                attempt.advance_payment_scan(conn, next_page)?;
                Outcome::At(now)
            } else {
                close_attempt(conn, &attempt.id)?;
                Outcome::Done("expired")
            }
        }
        Work::UnlinkedPayment { reference, session, metadata } => {
            // The charge may be visible before its subscription. Keep polling for the latter.
            let cancelled: Option<String> = conn
                .query_row(
                    "SELECT a.id FROM checkout_attempts a JOIN workspaces w ON w.id = a.workspace_id
                 WHERE a.environment = ?1 AND w.access_state = 'reservation_expired'
                   AND (a.session_id = ?2 OR (a.session_id IS NULL AND a.id = ?3 AND w.id = ?4))",
                    params![env, session, metadata.checkout_attempt_id, metadata.workspace_id],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(attempt) = &cancelled {
                review(conn, env, "cancelled_reservation", &reference, attempt)?;
            }
            if job.action == "checkout" {
                Outcome::Retry
            } else if cancelled.is_some() {
                Outcome::Done("refund_review")
            } else {
                Outcome::Done("quarantined")
            }
        }
        Work::CheckoutConflict(attempt, subscriptions) => {
            for id in subscriptions.iter().filter(|id| valid_id(id)).map(String::as_str).chain([attempt.as_str()]) {
                review(conn, env, "checkout_subscription_conflict", id, &attempt)?;
            }
            Outcome::Done("refund_review")
        }
        Work::Subscription(verified) => apply_subscription(conn, env, job, *verified, now, revocation)?,
        Work::Refund(record) => record_refund(conn, env, job, &record.0, &record.1, now)?,
    };
    Ok(result)
}

pub(super) fn expire_unverified(conn: &Transaction<'_>, env: &str, job: &Job, now: i64) -> Result<Option<Revocation>> {
    if job.action != "subscription" {
        return Ok(None);
    }
    let suspended: Option<(String, i64, i64)> = conn
        .query_row(
            "SELECT id, generation, billing_access_until FROM workspaces
             WHERE id = ?1 AND generation = ?2 AND access_state = 'active' AND billing_access_until <= ?3
               AND EXISTS (SELECT 1 FROM subscriptions WHERE workspace_id = workspaces.id AND environment = ?4
                   AND subscription_id = ?5 AND current = 1)",
            params![job.workspace, job.generation, now, env, job.reference],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    suspended.map(|(id, generation, until)| suspend_expired(conn, env, &id, generation, until, now)).transpose()
}

pub(super) fn suspend_expired(
    conn: &Transaction<'_>,
    env: &str,
    workspace: &str,
    old_generation: i64,
    until: i64,
    now: i64,
) -> Result<Revocation> {
    let managed = lifecycle::managed(conn, workspace)?;
    let deadline = until + i64::from(SUSPENDED_DATA_RETENTION_DAYS) * DAY;
    conn.execute(
        "UPDATE workspaces SET access_state = 'suspended', suspended_at = ?2, retention_deadline = ?3
         WHERE id = ?1",
        params![workspace, until, (!managed).then_some(deadline)],
    )?;
    let generation = lifecycle::revoke_ingress(conn, workspace, old_generation)?;
    if managed {
        enqueue(conn, env, "suspend", workspace, Some((workspace, generation)), now)?;
    } else {
        enqueue_suspension(conn, workspace, deadline, now)?;
    }
    email::supersede_stale_billing_notices(conn, workspace, None)?;
    Ok((workspace.to_owned(), old_generation))
}

pub(super) fn close_attempt(conn: &Connection, id: &str) -> Result<()> {
    conn.execute(
        "UPDATE checkout_attempts SET state = 'closed', checkout_url = NULL WHERE id = ?1 AND state = 'open'",
        [id],
    )?;
    conn.execute("DELETE FROM owner_trials WHERE attempt_id = ?1 AND consumed = 0", [id])?;
    Ok(())
}

struct Workspace {
    generation: i64,
    owner: String,
    access: String,
    slug: Option<String>,
    reservation: Option<String>,
    access_until: Option<i64>,
    suspended_at: Option<i64>,
    retention_deadline: Option<i64>,
}

fn workspace(conn: &Connection, id: &str) -> Result<Workspace> {
    Ok(conn.query_row(
        "SELECT w.generation, w.owner_id, w.access_state, w.slug, r.slug, w.billing_access_until,
                w.suspended_at, w.retention_deadline FROM workspaces w
          LEFT JOIN slug_reservations r ON r.workspace_id = w.id WHERE w.id = ?1",
        [id],
        |r| {
            Ok(Workspace {
                generation: r.get(0)?,
                owner: r.get(1)?,
                access: r.get(2)?,
                slug: r.get(3)?,
                reservation: r.get(4)?,
                access_until: r.get(5)?,
                suspended_at: r.get(6)?,
                retention_deadline: r.get(7)?,
            })
        },
    )?)
}

struct Bound {
    id: String,
    current: bool,
    trial_end: Option<i64>,
    grace_due: Option<i64>,
    grace_end: Option<i64>,
}

fn binding(conn: &Connection, attempt: &Attempt) -> Result<Option<Bound>> {
    Ok(conn
        .query_row(
            "SELECT subscription_id, current, trial_end, grace_due, grace_end FROM subscriptions WHERE attempt_id = ?1",
            [&attempt.id],
            |r| {
                Ok(Bound {
                    id: r.get(0)?,
                    current: r.get(1)?,
                    trial_end: r.get(2)?,
                    grace_due: r.get(3)?,
                    grace_end: r.get(4)?,
                })
            },
        )
        .optional()?)
}

fn checkout_payment_matches(attempt: &Attempt, payment: &Payment) -> bool {
    payment.metadata.matches(&attempt.workspace, &attempt.id)
        && payment.checkout_session_id.as_deref().is_some_and(valid_id)
        && attempt.session.as_ref().is_none_or(|id| payment.checkout_session_id.as_ref() == Some(id))
}

fn original_payment<'a>(attempt: &Attempt, payments: &'a [Payment]) -> Option<&'a Payment> {
    let mut candidates = payments.iter().filter(|payment| checkout_payment_matches(attempt, payment));
    let first = candidates.next()?;
    // Retries may produce several payment IDs within a single session. Never choose between sessions.
    let mut best = first;
    for payment in candidates {
        if payment.checkout_session_id != first.checkout_session_id {
            return None;
        }
        if payment.status.as_deref() == Some("succeeded") {
            best = payment;
        }
    }
    Some(best)
}

fn bind_initial(
    conn: &Connection,
    env: &str,
    verified: &Verification,
    workspace: &Workspace,
    now: i64,
) -> Result<Outcome> {
    let attempt = &verified.attempt;
    let sub = &verified.subscription;
    let sub_id = &sub.reference.subscription_id;
    let customer_id = &sub.customer.customer_id;
    let Some(payment) = original_payment(attempt, &verified.payments) else { return Ok(Outcome::Retry) };
    if sub.status == Status::Pending {
        return Ok(Outcome::Retry);
    }
    let authorised_checkout = payment.status.as_deref() == Some("succeeded");
    if !authorised_checkout {
        if sub.status != Status::Failed {
            return Ok(Outcome::Retry);
        }
        close_attempt(conn, &attempt.id)?;
        return Ok(Outcome::Done("released"));
    }
    let mandate =
        sub.payment_method_id.as_deref().is_some_and(valid_id) && payment.payment_method.as_deref() == Some("card");
    if (sub.trial_period_days != 0 && !mandate)
        || attempt.verified_email.as_ref().is_none_or(|email| {
            sub.customer.email.as_deref().and_then(crate::invites::normalise_email).as_ref() != Some(email)
        })
        || (attempt.trial_days != 0 && sub.trial_period_days == 0 && payment.total_amount < attempt.amount)
    {
        return Ok(Outcome::Done("quarantined"));
    }
    let existing: Option<(String, Option<i64>)> = conn
        .query_row(
            "SELECT s.state, w.billing_access_until FROM subscriptions s JOIN workspaces w ON w.id = s.workspace_id
          WHERE s.workspace_id = ?1 AND s.current = 1",
            [&attempt.workspace],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let can_replace = existing.is_none_or(|(state, until)| {
        workspace.access == "suspended"
            && matches!(state.as_str(), "cancelled" | "expired" | "failed")
            && until.is_none_or(|until| until <= now)
    });
    let customer_matches: bool = conn.query_row(
        "SELECT NOT EXISTS (
           SELECT 1 FROM billing_customers WHERE environment = ?1
             AND ((owner_id = ?2 AND customer_id <> ?3) OR (owner_id <> ?2 AND customer_id = ?3))
         )",
        params![env, attempt.owner, customer_id],
        |r| r.get(0),
    )?;
    let session_matches: bool = conn.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM checkout_attempts WHERE environment = ?1 AND id <> ?2 AND session_id = ?3)",
        params![env, attempt.id, payment.checkout_session_id],
        |r| r.get(0),
    )?;
    if !can_replace
        || !customer_matches
        || !session_matches
        || (workspace.slug.is_none() && workspace.reservation.is_none())
    {
        return Ok(Outcome::Done("quarantined"));
    }
    let trial_end = (sub.trial_period_days != 0).then(|| {
        let local = sub.created_at.as_second() + i64::from(sub.trial_period_days) * DAY;
        local.min(sub.next_billing_date.as_second())
    });
    conn.execute(
        "INSERT INTO billing_customers (environment, owner_id, customer_id) VALUES (?1, ?2, ?3)
         ON CONFLICT(environment, owner_id) DO NOTHING",
        params![env, attempt.owner, customer_id],
    )?;
    conn.execute("UPDATE subscriptions SET current = 0 WHERE workspace_id = ?1 AND current = 1", [&attempt.workspace])?;
    conn.execute(
        "INSERT INTO subscriptions (environment, subscription_id, attempt_id, workspace_id, customer_id, current, state, trial_end)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7)",
        params![env, sub_id, attempt.id, attempt.workspace, customer_id, sub.status.name(), trial_end],
    )?;
    conn.execute("UPDATE owner_trials SET consumed = 1 WHERE attempt_id = ?1", [&attempt.id])?;
    conn.execute(
        "UPDATE checkout_attempts SET state = 'bound', session_id = ?2, checkout_url = NULL WHERE id = ?1",
        params![attempt.id, payment.checkout_session_id],
    )?;
    Ok(Outcome::Done("bound"))
}

fn review(conn: &Connection, env: &str, reason: &str, reference: &str, attempt: &str) -> Result<()> {
    if conn.execute(
        "INSERT INTO billing_review (environment, reason, provider_reference, attempt_id)
         VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING",
        params![env, reason, reference, attempt],
    )? != 0
    {
        tracing::warn!(attempt_id = attempt, reason, "billing needs refund review");
    }
    Ok(())
}

fn checkout_conflict(conn: &Connection, attempt_id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM billing_review WHERE attempt_id = ?1 AND reason = 'checkout_subscription_conflict')",
        [attempt_id], |r| r.get(0),
    )?)
}

fn apply_subscription(
    conn: &Transaction<'_>,
    env: &str,
    job: &Job,
    verified: Verification,
    now: i64,
    revocation: &mut Option<Revocation>,
) -> Result<Outcome> {
    let attempt = &verified.attempt;
    let sub = &verified.subscription;
    let id = &sub.reference.subscription_id;
    let workspace = workspace(conn, &attempt.workspace)?;
    if workspace.access == "reservation_expired" {
        // The owner cancelled during provider verification. Retry to stop the subscription.
        review(conn, env, "cancelled_reservation", id, &attempt.id)?;
        return Ok(Outcome::Retry);
    }
    let Some(fresh) = checkout::attempt(conn, env, &attempt.id)? else { return Ok(Outcome::Done("quarantined")) };
    if (job.action == "subscription"
        && (job.workspace.as_deref() != Some(&attempt.workspace) || job.generation != Some(workspace.generation)))
        || workspace.owner != attempt.owner
        || workspace.generation != attempt.generation
        || workspace.generation != fresh.generation
        || matches!(workspace.access.as_str(), "deleting" | "deleted")
        || fresh.state == "closed"
        || (fresh.session.is_some() && fresh.session != attempt.session)
    {
        return Ok(Outcome::Done("quarantined"));
    }
    for payment in &verified.payments {
        let conflicts: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM billing_payments
              WHERE environment = ?1 AND payment_id = ?2 AND subscription_id <> ?3)",
            params![env, payment.payment_id, id],
            |row| row.get(0),
        )?;
        if conflicts {
            return Ok(Outcome::Done("quarantined"));
        }
    }
    let existing = binding(conn, attempt)?;
    let mut refund_review = false;
    for payment in &verified.payments {
        if payment.status.as_deref() == Some("succeeded")
            && (payment.currency != "USD" || sub.currency != "USD")
            && (existing.as_ref().is_some_and(|bound| bound.id == *id) || checkout_payment_matches(attempt, payment))
        {
            review(conn, env, "non_usd_payment", &payment.payment_id, &attempt.id)?;
            refund_review = true;
        }
    }
    if checkout_conflict(conn, &attempt.id)?
        || (refund_review
            && (existing.is_none() || sub.currency != "USD" || sub.recurring_pre_tax_amount != attempt.amount))
    {
        // Let the last verified deadline expire if a bound subscription changes currency.
        return Ok(if job.action == "subscription" { Outcome::Retry } else { Outcome::Done("refund_review") });
    }
    if sub.currency != "USD" || sub.recurring_pre_tax_amount != attempt.amount {
        return Ok(if job.action == "subscription" { Outcome::Retry } else { Outcome::Done("quarantined") });
    }
    let mut bound = match existing {
        Some(bound) if bound.id == *id => bound,
        Some(_) => return Ok(Outcome::Done("quarantined")),
        None => match bind_initial(conn, env, &verified, &workspace, now)? {
            Outcome::Done("bound") => binding(conn, attempt)?.expect("transaction just bound the subscription"),
            outcome => return Ok(outcome),
        },
    };
    if checkout::customer(conn, env, &attempt.owner)?.as_ref() != Some(&sub.customer.customer_id) {
        return Ok(Outcome::Done("quarantined"));
    }
    for payment in &verified.payments {
        record_payment(conn, env, id, attempt.amount, payment)?;
    }
    if !bound.current {
        return Ok(Outcome::Done("superseded"));
    }
    let billing_settled = sub.status != Status::Pending && verified.payments.iter().all(|payment| payment.is_settled());
    let cancelled_at =
        sub.cancelled_at.map(|date| date.as_second()).filter(|&date| date >= sub.created_at.as_second() && date <= now);
    let (paid, revoked): (Option<i64>, bool) = conn.query_row(
        "WITH periods AS (
            SELECT period_start, period_end, (p.fully_refunded OR p.amount <= coalesce((
                SELECT sum(r.amount) FROM billing_refunds r
                 WHERE r.environment = p.environment AND r.payment_id = p.payment_id
                   AND r.state = 'succeeded' AND r.currency = p.currency AND r.amount > 0
            ), 0)) AS revoked
              FROM billing_payments p WHERE p.environment = ?1 AND p.subscription_id = ?2
                AND p.period_start <= ?3
         )
         SELECT max(CASE WHEN NOT revoked THEN period_end END),
                coalesce(max(revoked AND period_start <= ?4 AND period_end > ?4), 0)
           FROM periods",
        params![env, id, now, cancelled_at.unwrap_or(now)],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    bound.trial_end = bound.trial_end.map(|end| end.min(sub.next_billing_date.as_second()));
    let mut access = entitlement(&verified, &bound, paid, now);
    let due = bound.trial_end.max(paid);
    let mut next = now + DAY;
    let revoked_access = revoked && paid.is_none_or(|end| end <= now);
    if revoked_access {
        let cutoff = if sub.status == Status::Cancelled && !sub.cancel_at_next_billing_date {
            cancelled_at.unwrap_or(now)
        } else {
            now
        };
        access = Entitlement { billing: sub.status.name(), until: Some(cutoff), grace_due: None, grace_end: None };
    } else if sub.status == Status::Active && !sub.cancel_at_next_billing_date && access.until == due {
        if let Some(due) = due.filter(|&due| {
            now >= due
                && !verified.payments.iter().any(|p| {
                    p.status.as_deref() == Some("succeeded")
                        && p.currency != "USD"
                        && p.created_at.is_none_or(|date| date.as_second() >= due)
                })
        }) {
            let cutoff = due + RENEWAL_WINDOW;
            if now < cutoff {
                next = (now + RENEWAL_POLL).min(cutoff);
                if workspace.access == "active" {
                    access.until = Some(cutoff);
                }
            } else if workspace.access_until == Some(cutoff) {
                access.until = Some(cutoff);
            }
        }
    }
    conn.execute(
        "UPDATE subscriptions SET state = ?3, paid_through = ?4, grace_due = ?5, grace_end = ?6, trial_end = ?7
          WHERE environment = ?1 AND subscription_id = ?2",
        params![env, id, sub.status.name(), paid, access.grace_due, access.grace_end, bound.trial_end],
    )?;
    let qualifies =
        access.until.is_some_and(|end| end > now) && (workspace.slug.is_some() || workspace.reservation.is_some());
    let renewal_settled = verified.payments.iter().any(|payment| {
        matches!(payment.status.as_deref(), Some("failed" | "cancelled"))
            && due.is_none_or(|end| payment.created_at.is_some_and(|at| at.as_second() >= end - CLOCK_SKEW))
    });
    let quiet_until = workspace.retention_deadline.map(|deadline| deadline + RENEWAL_WINDOW);
    let non_terminal_settled =
        matches!(sub.status, Status::OnHold | Status::Paused) && due.is_none_or(|end| end <= now) && renewal_settled;
    let retention_verified = billing_settled
        && !qualifies
        && (sub.status.is_terminal() || (non_terminal_settled && quiet_until.is_some_and(|until| now >= until)));
    let managed = lifecycle::managed(conn, &attempt.workspace)?;
    let desired = if !qualifies {
        "suspended"
    } else if managed {
        &workspace.access
    } else {
        "active"
    };
    let first_provision = qualifies && workspace.slug.is_none();
    let suspended_at = (!qualifies).then(|| {
        // The last stored gate includes any access granted while a renewal was pending.
        let closed = workspace.suspended_at.unwrap_or(workspace.access_until.unwrap_or(now).min(now));
        // A verified provider deadline can close access earlier than the stored gate.
        let cutoff = if revoked_access { access.until } else { access.grace_end };
        cutoff.map_or(closed, |end| end.min(closed))
    });
    conn.execute(
        "UPDATE workspaces SET billing_state = ?2, access_state = ?3, billing_access_until = ?4,
            suspended_at = CASE WHEN ?9 THEN coalesce(suspended_at, ?5) ELSE ?5 END,
            retention_deadline = CASE
                WHEN ?9 AND ?4 > ?10 AND retention_deadline <= ?10 THEN ?4 + ?8
                WHEN ?9 THEN retention_deadline ELSE ?5 + ?8 END,
            retention_billing_verified_at = CASE WHEN ?11 THEN ?10 END,
            slug = coalesce(slug, ?6)
          WHERE id = ?1 AND generation = ?7",
        params![
            attempt.workspace,
            access.billing,
            desired,
            access.until,
            suspended_at,
            first_provision.then_some(workspace.reservation).flatten(),
            workspace.generation,
            i64::from(SUSPENDED_DATA_RETENTION_DAYS) * DAY,
            managed,
            now,
            retention_verified
        ],
    )?;
    let generation = if desired == "suspended" && workspace.access != "suspended" {
        let generation = lifecycle::revoke_ingress(conn, &attempt.workspace, workspace.generation)?;
        *revocation = Some((attempt.workspace.clone(), workspace.generation));
        generation
    } else {
        workspace.generation
    };
    if first_provision {
        provision(conn, env, &attempt.workspace, generation, now)?;
    }
    if let Some(at) = suspended_at.filter(|_| workspace.access == "active") {
        if managed {
            enqueue(conn, env, "suspend", &attempt.workspace, Some((&attempt.workspace, generation)), now)?;
        } else {
            enqueue_suspension(conn, &attempt.workspace, at + i64::from(SUSPENDED_DATA_RETENTION_DAYS) * DAY, now)?;
        }
    }
    if managed && qualifies && workspace.access == "suspended" {
        lifecycle::request_resume(conn, env, &attempt.workspace, generation, now)?;
    }
    if let Some((due, grace_end)) = access.grace_due.zip(access.grace_end).filter(|_| access.billing == "past_due") {
        email::enqueue_payment_failure(conn, &attempt.workspace, &attempt.id, due, grace_end, now)?;
    }
    email::supersede_stale_billing_notices(conn, &attempt.workspace, None)?;
    if qualifies && access.billing == "trialing" && sub.status == Status::Active && !sub.cancel_at_next_billing_date {
        let charge_at = sub.next_billing_date.as_second();
        let remind_at = charge_at - TRIAL_NOTICE_SECS;
        if remind_at <= now {
            email::enqueue(
                conn,
                &attempt.workspace,
                &attempt.id,
                Notice::Trial { charge_at, cents: attempt.amount },
                now,
            )?;
        } else {
            next = next.min(remind_at);
            email::withdraw_trial(conn, &attempt.workspace, &attempt.id, now)?;
        }
    } else if bound.trial_end.is_some_and(|end| end > now) {
        email::withdraw_trial(conn, &attempt.workspace, &attempt.id, now)?;
    }
    // Keep retrying the same webhook even if the payment is missing from the subscription list.
    if !billing_settled {
        return Ok(Outcome::Retry);
    }
    let next = access.until.filter(|&end| end > now).map_or(next, |end| end.min(next));
    if job.action == "subscription" {
        if !qualifies && !retention_verified && workspace.retention_deadline.is_some_and(|deadline| deadline <= now) {
            if non_terminal_settled {
                if let Some(until) = quiet_until.filter(|&until| now < until) {
                    return Ok(Outcome::At((now + RENEWAL_POLL).min(until)));
                }
            }
            // A deadline check backs off while billing remains unresolved.
            return Ok(Outcome::Retry);
        }
        return Ok(Outcome::At(next));
    }
    schedule_subscription(conn, env, id, (&attempt.workspace, generation), next)?;
    Ok(Outcome::Done(if refund_review { "refund_review" } else { "reconciled" }))
}

pub(super) fn provision(conn: &Connection, env: &str, workspace: &str, generation: i64, now: i64) -> Result<()> {
    conn.execute("DELETE FROM slug_reservations WHERE workspace_id = ?1", [workspace])?;
    enqueue(conn, env, "provision", workspace, Some((workspace, generation)), now)
}

fn enqueue_suspension(tx: &Transaction<'_>, workspace: &str, retention_deadline: i64, now: i64) -> Result<()> {
    // The transaction calls this once for each active-to-suspended transition.
    email::enqueue_suspended(tx, workspace, &Uuid::new_v4().to_string(), retention_deadline, now)
}

fn schedule_subscription(conn: &Connection, env: &str, id: &str, workspace: (&str, i64), at: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
         VALUES (?1, 'subscription', ?2, ?3, ?4, ?5)
         ON CONFLICT(environment, action, reference) DO UPDATE SET run_after = min(run_after, excluded.run_after)",
        params![env, id, workspace.0, workspace.1, at],
    )?;
    Ok(())
}

struct Entitlement {
    billing: &'static str,
    until: Option<i64>,
    grace_due: Option<i64>,
    grace_end: Option<i64>,
}

fn entitlement(verified: &Verification, bound: &Bound, paid: Option<i64>, now: i64) -> Entitlement {
    let sub = &verified.subscription;
    let trial = bound.trial_end;
    let due = trial.max(paid);
    let mut result = Entitlement { billing: sub.status.name(), until: None, grace_due: None, grace_end: None };
    if let Some(due) = due.filter(|&due| due <= now) {
        let cap = due + i64::from(FAILED_PAYMENT_READ_ONLY_AFTER_DAYS) * DAY;
        let remembered = bound.grace_end.filter(|_| bound.grace_due == Some(due));
        let reported = verified.event.as_ref().and_then(|event| {
            let matching_cycle = event.kind.starts_with("subscription.")
                && event.subscription_status.as_deref() == Some("past_due")
                && event.next_billing == Some(sub.next_billing_date.as_second());
            let legacy_entry = event.kind == "subscription.past_due"
                && sub.status == Status::PastDue
                && event.subscription_status.is_none()
                && event.next_billing.is_none();
            event.grace_end.filter(|&end| {
                (matching_cycle || legacy_entry)
                    && event.occurred_at >= due
                    && event.occurred_at <= now + 300
                    && end >= event.occurred_at
            })
        });
        let known_end = remembered.into_iter().chain(reported).min();
        let in_grace = sub.status == Status::PastDue
            || (sub.status == Status::Active
                && !sub.cancel_at_next_billing_date
                && (known_end.is_some() || failed_renewal(verified, due, cap, now)));
        result.grace_end = known_end.or(in_grace.then_some(cap)).map(|end| end.min(cap));
        result.grace_due = result.grace_end.map(|_| due);
        if in_grace {
            result.billing = "past_due";
            result.until = result.grace_end;
            return result;
        }
    }
    match sub.status {
        Status::Active | Status::PastDue => {
            result.until =
                due.map(
                    |end| {
                        if sub.cancel_at_next_billing_date {
                            end.min(sub.next_billing_date.as_second())
                        } else {
                            end
                        }
                    },
                );
            if paid.is_some_and(|end| end > now) {
                result.billing = "paid";
            } else if trial.is_some_and(|end| end > now) {
                result.billing = "trialing";
            }
        }
        Status::Cancelled => {
            result.until = if sub.cancel_at_next_billing_date { due } else { paid };
        }
        _ => (),
    }
    result
}

fn failed_renewal(verified: &Verification, due: i64, cap: i64, now: i64) -> bool {
    // Dodo does not attach service periods to failed payments.
    verified.payments.iter().any(|payment| {
        payment.status.as_deref() == Some("failed")
            && payment.currency == "USD"
            && payment.charge_type.as_deref() == Some("renewal")
            && payment.total_amount >= verified.attempt.amount
            && payment.created_at.is_some_and(|date| {
                let at = date.as_second();
                at >= due && at <= now && at < cap
            })
    })
}

fn record_payment(conn: &Connection, env: &str, subscription: &str, price: i64, p: &Payment) -> Result<()> {
    if p.status.as_deref() != Some("succeeded") {
        return Ok(());
    }
    let period = if p.currency == "USD" && p.total_amount >= price {
        let mut matching = p.service_periods.iter().filter(|period| {
            period.subscription_id == subscription
                && period.starts_at < period.ends_at
                && (period.proration_factor == "1"
                    || period
                        .proration_factor
                        .strip_prefix("1.")
                        .is_some_and(|fraction| !fraction.is_empty() && fraction.bytes().all(|digit| digit == b'0')))
        });
        let first = matching.next();
        if matching.next().is_none() {
            first
        } else {
            None
        }
    } else {
        None
    };
    conn.execute(
        "INSERT INTO billing_payments (environment, payment_id, subscription_id, invoice_id, amount, currency, period_start, period_end, fully_refunded)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(environment, payment_id) DO UPDATE SET
            invoice_id = coalesce(billing_payments.invoice_id, excluded.invoice_id),
            period_start = coalesce(billing_payments.period_start, excluded.period_start),
            period_end = coalesce(billing_payments.period_end, excluded.period_end),
            fully_refunded = max(billing_payments.fully_refunded, excluded.fully_refunded)
         WHERE billing_payments.subscription_id = excluded.subscription_id
           AND billing_payments.amount = excluded.amount AND billing_payments.currency = excluded.currency",
        params![env, p.payment_id, subscription, p.invoice_id, p.total_amount, p.currency,
                period.map(|period| period.starts_at.as_second()), period.map(|period| period.ends_at.as_second()),
                p.refund_status.as_deref() == Some("full")],
    )?;
    Ok(())
}

fn record_refund(
    conn: &Connection,
    env: &str,
    job: &Job,
    refund: &Refund,
    payment: &Payment,
    now: i64,
) -> Result<Outcome> {
    let Some(subscription) = payment.subscription_id.as_deref() else { return Ok(Outcome::Done("quarantined")) };
    let binding: Option<(String, i64, i64, String, bool)> = conn
        .query_row(
            "SELECT s.workspace_id, a.generation, a.amount, a.id,
                EXISTS (SELECT 1 FROM billing_payments p WHERE p.environment = s.environment
                 AND p.subscription_id = s.subscription_id AND p.payment_id = ?2)
           FROM subscriptions s JOIN checkout_attempts a ON a.id = s.attempt_id
          WHERE s.environment = ?1 AND s.subscription_id = ?3 AND s.customer_id = ?4",
            params![env, payment.payment_id, subscription, payment.customer.customer_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((workspace, generation, price, attempt, ledger)) = binding else {
        if let Some(attempt_id) = &payment.metadata.checkout_attempt_id {
            if checkout::attempt(conn, env, attempt_id)?
                .is_some_and(|a| a.state != "closed" && payment.metadata.matches(&a.workspace, &a.id))
            {
                return Ok(Outcome::Retry);
            }
        }
        return Ok(Outcome::Done("quarantined"));
    };
    if !matches!(refund.status.as_str(), "succeeded" | "failed") {
        return Ok(Outcome::Retry);
    }
    if !ledger {
        if payment.status.as_deref() != Some("succeeded") {
            return Ok(Outcome::Retry);
        }
        let conflict: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM billing_payments WHERE environment = ?1 AND payment_id = ?2)",
            params![env, payment.payment_id],
            |r| r.get(0),
        )?;
        if conflict {
            return Ok(Outcome::Done("quarantined"));
        }
    }
    record_payment(conn, env, subscription, price, payment)?;
    if payment.currency != "USD" {
        review(conn, env, "non_usd_payment", &payment.payment_id, &attempt)?;
    }
    let changed = conn.execute(
        "INSERT INTO billing_refunds (environment, refund_id, payment_id, state, amount, currency)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(environment, refund_id) DO UPDATE SET state = excluded.state,
            amount = excluded.amount, currency = excluded.currency
         WHERE billing_refunds.payment_id = excluded.payment_id AND billing_refunds.state <> 'succeeded'
            AND billing_refunds.state <> excluded.state",
        params![env, refund.refund_id, refund.payment_id, refund.status, refund.amount, refund.currency],
    )?;
    if changed != 0 {
        if refund.status == "failed" {
            tracing::warn!(job_id = job.id, "a Dodo refund failed");
        }
        schedule_subscription(conn, env, subscription, (&workspace, generation), now)?;
    }
    Ok(Outcome::Done("reconciled"))
}
