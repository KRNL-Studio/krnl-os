use anyhow::Result;
use krnl_store::rusqlite::{params, Connection, OptionalExtension};

use super::checkout::{self, Attempt, SESSION_TTL};
use super::dodo::{Payment, Refund, Status, Subscription};
use super::queue::{enqueue, Job};
use super::{valid_id, Billing, Event, DAY};
use crate::db::ControlDb;
use crate::policy::{FAILED_PAYMENT_READ_ONLY_AFTER_DAYS, SUSPENDED_DATA_RETENTION_DAYS};

pub(super) enum Work {
    Retry,
    Done(&'static str),
    CheckoutOpen(i64),
    Subscription(Box<Verification>),
    Refund(Box<(Refund, Payment)>),
}

pub(super) enum Outcome {
    Retry,
    Done(&'static str),
    At(i64),
}

pub(super) struct Verification {
    attempt: Attempt,
    subscription: Subscription,
    payments: Vec<Payment>,
    event: Option<Event>,
}

const QUARANTINED: Work = Work::Done("quarantined");
const IGNORED: Work = Work::Done("ignored");

pub(super) async fn fetch(db: &ControlDb, billing: &Billing, job: &Job) -> Result<Work> {
    let env = billing.environment;
    match job.action.as_str() {
        "checkout" => {
            let id = job.reference.clone();
            let attempt = db.run(move |conn| checkout::attempt(conn, env, &id)).await?;
            let Some(attempt) = attempt.filter(|attempt| attempt.state == "open") else { return Ok(IGNORED) };
            if job.workspace.as_deref() != Some(&attempt.workspace) || job.generation != Some(attempt.generation) {
                return Ok(QUARANTINED);
            }
            recover_checkout(db, billing, attempt).await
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
            verify_event(db, billing, event).await
        }
        _ => unreachable!("only billing jobs can be leased"),
    }
}

async fn recover_checkout(db: &ControlDb, billing: &Billing, attempt: Attempt) -> Result<Work> {
    let provider = &billing.provider;
    let Some(id) = &attempt.session else {
        // There is no documented lookup for an unknown checkout session ID. Once a subscription
        // exists, use the exact metadata and its attributed checkout payment to recover it.
        let matches =
            provider.find_subscriptions(attempt.created_at - 60, &attempt.product, &attempt.metadata()).await?;
        if matches.len() != 1 {
            return Ok(Work::Retry);
        }
        return verify_subscription(db, billing, &matches[0].subscription_id, None, None).await;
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
    }
    let expires = checkout.created_at.as_second() + SESSION_TTL;
    match checkout.payment_status.as_deref() {
        None | Some("failed" | "cancelled") => Ok(Work::CheckoutOpen(expires)),
        _ => Ok(Work::Retry),
    }
}

async fn verify_event(db: &ControlDb, billing: &Billing, event: Event) -> Result<Work> {
    let provider = &billing.provider;
    if matches!(event.kind.as_str(), "refund.succeeded" | "refund.failed") {
        let (Some(refund_id), Some(payment_id)) = (&event.refund, &event.payment) else { return Ok(QUARANTINED) };
        if !valid_id(refund_id) || !valid_id(payment_id) {
            return Ok(QUARANTINED);
        }
        let refund = provider.refund(refund_id).await?;
        let payment = provider.payment(payment_id).await?;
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
    let Some(subscription) = subscription else { return Ok(QUARANTINED) };
    verify_subscription(db, billing, &subscription, payment, Some(event)).await
}

async fn verify_subscription(
    db: &ControlDb,
    billing: &Billing,
    id: &str,
    payment: Option<Payment>,
    event: Option<Event>,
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
        || event.as_ref().is_some_and(|event| {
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
        || sub.currency != "USD"
        || sub.recurring_pre_tax_amount != attempt.amount
        || sub.payment_frequency_count != 1
        || sub.payment_frequency_interval != "Month"
        || sub.trial_period_days != attempt.trial_days
        || sub.created_at.as_second() < attempt.created_at - 60
    {
        return Ok(QUARANTINED);
    }
    let mut payments = provider.payments(id).await?;
    payments.retain(|p| valid_id(&p.payment_id) && p.belongs_to(&sub));
    if let Some(payment) = payment {
        payments.retain(|listed| listed.payment_id != payment.payment_id);
        payments.push(payment);
    }
    Ok(Work::Subscription(Box::new(Verification { attempt, subscription: sub, payments, event })))
}

fn metadata_agrees(event: &super::Metadata, verified: &super::Metadata) -> bool {
    event.workspace_id.as_ref().is_none_or(|value| verified.workspace_id.as_ref() == Some(value))
        && event.checkout_attempt_id.as_ref().is_none_or(|value| verified.checkout_attempt_id.as_ref() == Some(value))
}

pub(super) fn apply(conn: &Connection, env: &str, job: &Job, work: Work, now: i64) -> Result<Outcome> {
    let result = match work {
        Work::Retry => Outcome::Retry,
        Work::Done("quarantined") if job.action == "subscription" => Outcome::Retry,
        Work::Done(result) => Outcome::Done(result),
        Work::CheckoutOpen(expires) if now < expires => Outcome::At((now + 300).min(expires)),
        Work::CheckoutOpen(_) => {
            let Some(attempt) = checkout::attempt(conn, env, &job.reference)? else {
                return Ok(Outcome::Done("ignored"));
            };
            close_attempt(conn, &attempt)?;
            Outcome::Done("expired")
        }
        Work::Subscription(verified) => apply_subscription(conn, env, job, *verified, now)?,
        Work::Refund(record) => record_refund(conn, env, job, &record.0, &record.1)?,
    };
    Ok(result)
}

pub(super) fn expire_unverified(conn: &Connection, env: &str, job: &Job, now: i64) -> Result<()> {
    if job.action != "subscription" {
        return Ok(());
    }
    conn.execute(
        "UPDATE workspaces SET access_state = 'suspended',
            retention_deadline = coalesce(retention_deadline, ?5)
          WHERE id = ?1 AND generation = ?2 AND access_state = 'active' AND billing_access_until <= ?3
            AND EXISTS (SELECT 1 FROM subscriptions WHERE workspace_id = workspaces.id AND environment = ?4
                   AND subscription_id = ?6 AND current = 1)",
        params![
            job.workspace,
            job.generation,
            now,
            env,
            now + i64::from(SUSPENDED_DATA_RETENTION_DAYS) * DAY,
            job.reference
        ],
    )?;
    Ok(())
}

fn close_attempt(conn: &Connection, attempt: &Attempt) -> Result<()> {
    conn.execute(
        "UPDATE checkout_attempts SET state = 'closed', checkout_url = NULL WHERE id = ?1 AND state = 'open'",
        [&attempt.id],
    )?;
    conn.execute("DELETE FROM owner_trials WHERE attempt_id = ?1 AND consumed = 0", [&attempt.id])?;
    Ok(())
}

struct Workspace {
    generation: i64,
    owner: String,
    access: String,
    slug: Option<String>,
    reservation: Option<String>,
}

fn workspace(conn: &Connection, id: &str) -> Result<Workspace> {
    Ok(conn.query_row(
        "SELECT w.generation, w.owner_id, w.access_state, w.slug, r.slug FROM workspaces w
          LEFT JOIN slug_reservations r ON r.workspace_id = w.id WHERE w.id = ?1",
        [id],
        |r| {
            Ok(Workspace {
                generation: r.get(0)?,
                owner: r.get(1)?,
                access: r.get(2)?,
                slug: r.get(3)?,
                reservation: r.get(4)?,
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

fn original_payment<'a>(attempt: &Attempt, payments: &'a [Payment]) -> Option<&'a Payment> {
    let mut candidates = payments.iter().filter(|payment| {
        payment.metadata.matches(&attempt.workspace, &attempt.id)
            && payment.checkout_session_id.as_deref().is_some_and(valid_id)
            && attempt.session.as_ref().is_none_or(|id| payment.checkout_session_id.as_ref() == Some(id))
    });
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
        close_attempt(conn, attempt)?;
        return Ok(Outcome::Done("released"));
    }
    let mandate =
        sub.payment_method_id.as_deref().is_some_and(valid_id) && payment.payment_method.as_deref() == Some("card");
    if attempt.trial_days != 0 && !mandate {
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
    let trial_end = (attempt.trial_days != 0).then(|| {
        let local = sub.created_at.as_second() + i64::from(attempt.trial_days) * DAY;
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

fn apply_subscription(conn: &Connection, env: &str, job: &Job, verified: Verification, now: i64) -> Result<Outcome> {
    let attempt = &verified.attempt;
    let sub = &verified.subscription;
    let id = &sub.reference.subscription_id;
    let workspace = workspace(conn, &attempt.workspace)?;
    let Some(fresh) = checkout::attempt(conn, env, &attempt.id)? else { return Ok(Outcome::Done("quarantined")) };
    if (job.action == "subscription"
        && (job.workspace.as_deref() != Some(&attempt.workspace) || job.generation != Some(workspace.generation)))
        || workspace.owner != attempt.owner
        || workspace.generation != attempt.generation
        || workspace.access == "deleted"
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
    let mut bound = match binding(conn, attempt)? {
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
    let paid: Option<i64> = conn.query_row(
        "SELECT max(period_end) FROM billing_payments WHERE environment = ?1
           AND subscription_id = ?2 AND period_start <= ?3",
        params![env, id, now],
        |r| r.get(0),
    )?;
    bound.trial_end = bound.trial_end.map(|end| end.min(sub.next_billing_date.as_second()));
    let access = entitlement(&verified, &bound, paid, now);
    conn.execute(
        "UPDATE subscriptions SET state = ?3, paid_through = ?4, grace_due = ?5, grace_end = ?6, trial_end = ?7
          WHERE environment = ?1 AND subscription_id = ?2",
        params![env, id, sub.status.name(), paid, access.grace_due, access.grace_end, bound.trial_end],
    )?;
    let qualifies =
        access.until.is_some_and(|end| end > now) && (workspace.slug.is_some() || workspace.reservation.is_some());
    let desired = if qualifies { "active" } else { "suspended" };
    let first_provision = qualifies && workspace.slug.is_none();
    conn.execute(
        "UPDATE workspaces SET billing_state = ?2, access_state = ?3, billing_access_until = ?4,
            retention_deadline = CASE WHEN ?3 = 'active' THEN NULL ELSE coalesce(retention_deadline, ?5) END,
            slug = coalesce(slug, ?6)
          WHERE id = ?1 AND generation = ?7",
        params![
            attempt.workspace,
            access.billing,
            desired,
            access.until,
            now + i64::from(SUSPENDED_DATA_RETENTION_DAYS) * DAY,
            first_provision.then_some(workspace.reservation).flatten(),
            workspace.generation
        ],
    )?;
    if first_provision {
        conn.execute("DELETE FROM slug_reservations WHERE workspace_id = ?1", [&attempt.workspace])?;
        enqueue(conn, env, "provision", &attempt.workspace, Some((&attempt.workspace, workspace.generation)), now)?;
    }
    let next = access.until.filter(|&end| end > now).map_or(now + DAY, |end| end.min(now + DAY));
    if job.action == "subscription" {
        return Ok(Outcome::At(next));
    }
    enqueue(conn, env, "subscription", id, Some((&attempt.workspace, workspace.generation)), next)?;
    conn.execute(
        "UPDATE jobs SET run_after = min(run_after, ?3)
          WHERE environment = ?1 AND action = 'subscription' AND reference = ?2",
        params![env, id, next],
    )?;
    Ok(Outcome::Done("reconciled"))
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
    let failed_collection = |due| {
        verified.payments.iter().any(|p| {
            p.status.as_deref() == Some("failed")
                && p.currency == "USD"
                && p.service_periods.iter().any(|period| {
                    period.subscription_id == sub.reference.subscription_id && period.starts_at.as_second() == due
                })
        })
    };
    match sub.status {
        Status::PastDue | Status::Active
            if due.is_some_and(|due| sub.status == Status::PastDue || (due <= now && failed_collection(due))) =>
        {
            let due = due.expect("guard requires a known entitlement deadline");
            let local = due + i64::from(FAILED_PAYMENT_READ_ONLY_AFTER_DAYS) * DAY;
            let remembered = (bound.grace_due == Some(due)).then_some(bound.grace_end).flatten();
            let reported = verified.event.as_ref().and_then(|event| {
                (event.kind == "subscription.past_due" && event.occurred_at >= due && event.occurred_at <= now + 300)
                    .then_some(event.grace_end)
                    .flatten()
                    .filter(|end| *end >= due)
            });
            let end = remembered.into_iter().chain(reported).fold(local, i64::min);
            result.billing = "past_due";
            result.until = Some(end);
            result.grace_due = Some(due);
            result.grace_end = Some(end);
        }
        Status::Active => {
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
        "INSERT INTO billing_payments (environment, payment_id, subscription_id, invoice_id, amount, currency, period_start, period_end)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(environment, payment_id) DO UPDATE SET
            invoice_id = coalesce(billing_payments.invoice_id, excluded.invoice_id),
            period_start = coalesce(billing_payments.period_start, excluded.period_start),
            period_end = coalesce(billing_payments.period_end, excluded.period_end)
         WHERE billing_payments.amount = excluded.amount AND billing_payments.currency = excluded.currency",
        params![env, p.payment_id, subscription, p.invoice_id, p.total_amount, p.currency,
                period.map(|period| period.starts_at.as_second()), period.map(|period| period.ends_at.as_second())],
    )?;
    Ok(())
}

fn record_refund(conn: &Connection, env: &str, job: &Job, refund: &Refund, payment: &Payment) -> Result<Outcome> {
    let Some(subscription) = payment.subscription_id.as_deref() else { return Ok(Outcome::Done("quarantined")) };
    let ledger: bool = conn.query_row(
        "SELECT EXISTS (
           SELECT 1 FROM billing_payments p JOIN subscriptions s USING (environment, subscription_id)
            WHERE p.environment = ?1 AND p.payment_id = ?2 AND p.subscription_id = ?3 AND s.customer_id = ?4
         )",
        params![env, payment.payment_id, subscription, payment.customer.customer_id],
        |r| r.get(0),
    )?;
    if !ledger {
        if let Some(attempt_id) = &payment.metadata.checkout_attempt_id {
            if checkout::attempt(conn, env, attempt_id)?
                .is_some_and(|a| a.state != "closed" && payment.metadata.matches(&a.workspace, &a.id))
            {
                return Ok(Outcome::Retry);
            }
        }
        return Ok(Outcome::Done("quarantined"));
    }
    if !matches!(refund.status.as_str(), "succeeded" | "failed") {
        return Ok(Outcome::Retry);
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
    if changed != 0 && refund.status == "failed" {
        tracing::warn!(job_id = job.id, "a Dodo refund failed");
    }
    Ok(Outcome::Done("reconciled"))
}
