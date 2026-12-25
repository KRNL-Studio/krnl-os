use std::sync::Arc;

use anyhow::Result;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::Form;
use krnl_store::rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::Deserialize;
use uuid::Uuid;

use super::{
    comp,
    dodo::{CheckoutCreation, CheckoutPaymentBatch, SubscriptionBatch},
    queue, reconcile, seat,
    trial::{self, TrialOffer, Trials},
    Billing, DAY,
};
use crate::db::Plan;
use crate::policy::{SOLO_MONTHLY_USD_CENTS, TEAM_MONTHLY_USD_CENTS_PER_SEAT, TRIAL_DAYS};
use crate::{db_result, now, page, provider_page, session_digest, ui, Dashboard, HttpResult};

const CONTINUE: &str = "Continue to payment";
pub(super) const SESSION_TTL: i64 = DAY;
pub(super) const CLOCK_SKEW: i64 = 60;
const CREATE_WINDOW: i64 = 60;

#[derive(Clone)]
pub(super) struct Attempt {
    pub id: String,
    pub workspace: String,
    pub owner: String,
    pub generation: i64,
    pub product: String,
    pub quantity: u32,
    pub amount: i64,
    /// Days before the first charge.
    pub trial_days: u32,
    /// They are what is left of an open trial, not a card trial.
    pub open_trial: bool,
    pub customer: Option<String>,
    pub verified_email: Option<String>,
    pub created_at: i64,
    pub create_until: i64,
    pub subscription_scan_page: Option<u64>,
    pub subscription_scan_match: Option<String>,
    pub payment_scan_page: u64,
    pub session: Option<String>,
    pub url: Option<String>,
    pub state: String,
}

impl Attempt {
    pub fn metadata(&self) -> super::dodo::Metadata {
        super::dodo::Metadata { workspace_id: Some(self.workspace.clone()), checkout_attempt_id: Some(self.id.clone()) }
    }

    pub fn payment_scan_end(&self) -> i64 {
        // The last possible session can live for a full TTL after the create window.
        self.create_until.max(self.created_at) + SESSION_TTL + CLOCK_SKEW
    }

    pub async fn scan_subscriptions(&self, billing: &Billing) -> Result<SubscriptionBatch> {
        billing
            .provider
            .find_subscriptions(
                self.created_at - CLOCK_SKEW,
                &self.product,
                self.customer.as_deref(),
                &self.metadata(),
                self.subscription_scan_page.unwrap_or(0),
            )
            .await
    }

    pub fn set_subscription_scan(
        &self,
        conn: &Connection,
        next_page: Option<u64>,
        matched: Option<&str>,
    ) -> Result<()> {
        conn.execute(
            "UPDATE checkout_attempts SET subscription_scan_page = ?2, subscription_scan_match = ?3
             WHERE id = ?1 AND state <> 'bound' AND subscription_scan_page IS ?4",
            params![self.id, next_page, matched, self.subscription_scan_page],
        )?;
        Ok(())
    }

    pub async fn scan_payments(&self, billing: &Billing) -> Result<CheckoutPaymentBatch> {
        let page = billing
            .provider
            .find_checkout_payments(
                self.created_at - CLOCK_SKEW,
                self.payment_scan_end(),
                self.customer.as_deref(),
                &self.metadata(),
                self.payment_scan_page,
            )
            .await?;
        anyhow::ensure!(
            page.payments
                .iter()
                .all(|payment| self.customer.as_ref().is_none_or(|id| id == &payment.customer.customer_id)),
            "Dodo payment has a different customer binding"
        );
        Ok(page)
    }

    pub fn advance_payment_scan(&self, conn: &Connection, next_page: u64) -> Result<()> {
        conn.execute(
            "UPDATE checkout_attempts SET payment_scan_page = ?2
             WHERE id = ?1 AND state <> 'bound' AND session_id IS NULL AND payment_scan_page = ?3",
            params![self.id, next_page, self.payment_scan_page],
        )?;
        Ok(())
    }
}

const ATTEMPT_COLUMNS: &str = "
    SELECT id, workspace_id, owner_id, generation, product_id, quantity, amount,
           trial_days + open_trial_days, expected_customer, created_at, session_id, checkout_url, state, verified_email, create_until,
           payment_scan_page, subscription_scan_page, subscription_scan_match, open_trial_days > 0
      FROM checkout_attempts WHERE environment = ?1";

fn attempt_row(row: &Row<'_>) -> krnl_store::rusqlite::Result<Attempt> {
    Ok(Attempt {
        id: row.get(0)?,
        workspace: row.get(1)?,
        owner: row.get(2)?,
        generation: row.get(3)?,
        product: row.get(4)?,
        quantity: row.get(5)?,
        amount: row.get(6)?,
        trial_days: row.get(7)?,
        customer: row.get(8)?,
        created_at: row.get(9)?,
        session: row.get(10)?,
        url: row.get(11)?,
        state: row.get(12)?,
        verified_email: row.get(13)?,
        create_until: row.get(14)?,
        payment_scan_page: row.get(15)?,
        subscription_scan_page: row.get(16)?,
        subscription_scan_match: row.get(17)?,
        open_trial: row.get(18)?,
    })
}

pub(super) fn attempt(conn: &Connection, env: &str, id: &str) -> Result<Option<Attempt>> {
    Ok(conn.query_row(&format!("{ATTEMPT_COLUMNS} AND id = ?2"), params![env, id], attempt_row).optional()?)
}

// Cancellation closes the local offer immediately. Keep polling the provider until
// the session settles, including when we lost the reply to checkout creation.
pub(super) fn recovery_attempt(conn: &Connection, env: &str, id: &str) -> Result<Option<Attempt>> {
    Ok(conn
        .query_row(
            &format!(
                "{ATTEMPT_COLUMNS} AND id = ?2 AND (state = 'open' OR
            (state = 'closed' AND EXISTS (SELECT 1 FROM workspaces
               WHERE id = checkout_attempts.workspace_id AND access_state = 'reservation_expired')))"
            ),
            params![env, id],
            attempt_row,
        )
        .optional()?)
}

pub(super) fn open_attempt(conn: &Connection, env: &str, workspace: &str) -> Result<Option<Attempt>> {
    Ok(conn
        .query_row(
            &format!("{ATTEMPT_COLUMNS} AND workspace_id = ?2 AND state = 'open'"),
            params![env, workspace],
            attempt_row,
        )
        .optional()?)
}

pub(super) fn customer(conn: &Connection, env: &str, owner: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT customer_id FROM billing_customers WHERE environment = ?1 AND owner_id = ?2",
            params![env, owner],
            |row| row.get(0),
        )
        .optional()?)
}

struct Offer {
    grant: Option<comp::Grant>,
    generation: i64,
    product: String,
    quantity: u32,
    amount: i64,
    trial_days: u32,
    open_trial: bool,
    customer: Option<String>,
}

fn offer(
    conn: &Connection,
    billing: &Billing,
    trials: &Trials,
    digest: [u8; 32],
    owner: &str,
    workspace: &str,
    clock: i64,
) -> Result<HttpResult<Offer>> {
    let Some((plan, quantity, generation, access, comp_ended, reserved, trial_end)) = conn
        .query_row(
            "SELECT plan, seats, generation, access_state, billing_state = 'comp_ended',
                    EXISTS (SELECT 1 FROM slug_reservations WHERE workspace_id = w.id AND expires_at > ?3),
                    CASE WHEN (billing_state IN ('open_trial', 'open_trial_ended', 'seat_ended')
                               OR billing_state = 'seat' AND billing_access_until < ?4) AND NOT EXISTS (
                        SELECT 1 FROM resources WHERE workspace_id = w.id
                           AND (provision_review IS NOT NULL OR lifecycle_review IS NOT NULL)
                    ) THEN billing_access_until END
               FROM workspaces w WHERE id = ?1 AND owner_id = ?2 AND access_state NOT IN ('deleting', 'deleted')",
            params![workspace, owner, clock, seat::STAYS],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, bool>(4)?,
                    row.get::<_, bool>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(Err(StatusCode::NOT_FOUND));
    };
    let env = billing.environment;
    let existing = open_attempt(conn, env, workspace)?;
    let prior: Option<String> = conn
        .query_row("SELECT state FROM subscriptions WHERE workspace_id = ?1 AND current = 1", [workspace], |row| {
            row.get(0)
        })
        .optional()?;
    if existing.is_none()
        && trial_end.is_none()
        && !(reserved && access == "pending_checkout"
            || access == "suspended"
                && (comp_ended || matches!(prior.as_deref(), Some("cancelled" | "expired" | "failed"))))
    {
        return Ok(Err(StatusCode::CONFLICT));
    }
    let (plan, product, rate) = match plan.as_str() {
        "solo" => (Plan::Solo, &billing.solo, SOLO_MONTHLY_USD_CENTS),
        "team" => (Plan::Team, &billing.team, TEAM_MONTHLY_USD_CENTS_PER_SEAT),
        _ => return Ok(Err(StatusCode::UNPROCESSABLE_ENTITY)),
    };
    let amount = i64::from(rate) * i64::from(quantity);
    if !plan.accepts(quantity) || amount > i64::from(i32::MAX) {
        return Ok(Err(StatusCode::UNPROCESSABLE_ENTITY));
    }
    let grant = comp::matching(conn, digest, workspace, clock)?;
    let customer = customer(conn, env, owner)?;
    let email = crate::db::session_email(conn, digest)?;
    let mut open_trial = false;
    let trial_days = if let Some(attempt) = existing {
        if attempt.product != *product || attempt.quantity != quantity || attempt.generation != generation {
            return Ok(Err(StatusCode::CONFLICT));
        }
        open_trial = attempt.open_trial;
        attempt.trial_days
    } else if let Some(end) = trial_end {
        let left = trial::days_left(end, clock);
        open_trial = left > 0;
        left
    } else if grant.is_none()
        && prior.is_none()
        && trial::offer(conn, trials, owner, email.as_deref(), clock)? == TrialOffer::Card
    {
        TRIAL_DAYS
    } else {
        0
    };
    Ok(Ok(Offer { grant, generation, product: product.clone(), quantity, amount, trial_days, open_trial, customer }))
}

enum Start {
    New(Box<Attempt>),
    Resume(String),
    Pending,
    Comp,
}

fn start(
    conn: &mut Connection,
    billing: &Billing,
    trials: &Trials,
    digest: [u8; 32],
    workspace: &str,
    form: &Confirm,
    clock: i64,
) -> Result<HttpResult<Start>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(owner) = crate::db::session_owner(&tx, digest, clock)? else {
        return Ok(Err(StatusCode::UNAUTHORIZED));
    };
    let Some(email) = crate::db::session_email(&tx, digest)?.as_deref().and_then(crate::invites::normalise_email)
    else {
        return Ok(Err(StatusCode::FORBIDDEN));
    };
    let offer = match offer(&tx, billing, trials, digest, &owner, workspace, clock)? {
        Ok(offer) => offer,
        Err(status) => return Ok(Err(status)),
    };
    // Recheck the displayed quote under the write lock. A stale free form must never start a payment.
    if offer.grant.as_ref().map(|g| &g.id) != form.quote_id.as_ref()
        || offer.trial_days != form.trial_days
        || offer.quantity != form.quantity
        || (form.terms_version, form.privacy_version) != crate::ui::checkout_versions()
    {
        return Ok(Err(StatusCode::CONFLICT));
    }
    let env = billing.environment;
    if let Some(grant) = offer.grant {
        comp::accept(&tx, &grant, workspace, (form.terms_version, form.privacy_version), clock)?;
        reconcile::provision(&tx, env, workspace, offer.generation, clock)?;
        crate::db::audit(&tx, &owner, Some(workspace), "billing.comp_started", clock)?;
        tx.commit()?;
        return Ok(Ok(Start::Comp));
    }
    if let Some(attempt) = open_attempt(&tx, env, workspace)? {
        let resume = attempt
            .url
            .filter(|_| attempt.verified_email.as_ref() == Some(&email) && clock < attempt.created_at + SESSION_TTL);
        let Some(url) = resume else { return Ok(Ok(Start::Pending)) };
        form.record_acceptance(&tx, &attempt.id, clock)?;
        tx.commit()?;
        return Ok(Ok(Start::Resume(url)));
    }
    // Until an owner has a bound customer, only one checkout may create one for that owner.
    let first_checkout_open: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM checkout_attempts WHERE owner_id = ?1 AND state = 'open')",
        [&owner],
        |row| row.get(0),
    )?;
    if offer.customer.is_none() && first_checkout_open {
        return Ok(Ok(Start::Pending));
    }
    let attempt = Attempt {
        id: Uuid::new_v4().to_string(),
        workspace: workspace.to_owned(),
        owner,
        generation: offer.generation,
        product: offer.product,
        quantity: offer.quantity,
        amount: offer.amount,
        trial_days: offer.trial_days,
        open_trial: offer.open_trial,
        customer: offer.customer,
        verified_email: Some(email),
        created_at: clock,
        create_until: clock + CREATE_WINDOW,
        subscription_scan_page: Some(0),
        subscription_scan_match: None,
        payment_scan_page: 0,
        session: None,
        url: None,
        state: "open".into(),
    };
    tx.execute(
        "INSERT INTO checkout_attempts (id, workspace_id, owner_id, environment, generation, product_id,
                                        quantity, amount, trial_days, expected_customer, created_at, state, verified_email, create_until,
                                        open_trial_days)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'open', ?12, ?13, ?14)",
        params![
            attempt.id,
            attempt.workspace,
            attempt.owner,
            env,
            attempt.generation,
            attempt.product,
            attempt.quantity,
            attempt.amount,
            if attempt.open_trial { 0 } else { attempt.trial_days },
            attempt.customer,
            clock,
            attempt.verified_email,
            attempt.create_until,
            if attempt.open_trial { attempt.trial_days } else { 0 }
        ],
    )?;
    form.record_acceptance(&tx, &attempt.id, clock)?;
    if attempt.trial_days != 0 && !attempt.open_trial {
        tx.execute(
            "INSERT INTO owner_trials (owner_id, attempt_id) VALUES (?1, ?2)",
            params![attempt.owner, attempt.id],
        )?;
    }
    queue::enqueue(&tx, env, "checkout", &attempt.id, Some((&attempt.workspace, attempt.generation)), clock + 30)?;
    crate::db::audit(&tx, &attempt.owner, Some(&attempt.workspace), "billing.checkout_started", clock)?;
    tx.commit()?;
    Ok(Ok(Start::New(Box::new(attempt))))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Confirm {
    csrf_token: String,
    quote_id: Option<String>,
    quantity: u32,
    trial_days: u32,
    terms_version: u32,
    privacy_version: u32,
}

impl Confirm {
    fn record_acceptance(&self, tx: &krnl_store::rusqlite::Transaction<'_>, attempt: &str, clock: i64) -> Result<()> {
        tx.execute(
            "INSERT INTO checkout_acceptances (attempt_id, terms_version, privacy_version, accepted_at)
             VALUES (?1, ?2, ?3, ?4) ON CONFLICT (attempt_id, terms_version, privacy_version) DO NOTHING",
            params![attempt, self.terms_version, self.privacy_version, clock],
        )?;
        Ok(())
    }
}

fn quote_summary(offer: &Offer, estimated: impl std::fmt::Display, terms: &ui::PlanTerms) -> String {
    let amount = format!("${}.{:02}", offer.amount / 100, offer.amount % 100);
    let quantity = offer.quantity;
    let seat = if quantity == 1 { "seat" } else { "seats" };
    let period = terms.period();
    let included = terms.owner_inclusion();
    let details = if offer.trial_days == 0 {
        format!("If you complete checkout today, your estimated first charge is {estimated} UTC.")
    } else if offer.open_trial {
        format!(
            "You keep the free days you have left. If you complete checkout today, your first charge is due on \
             {estimated} UTC, when they are over. Our merchant of record takes your card now and shows what is due \
             today before you confirm."
        )
    } else {
        format!(
            "The {}-day trial requires a card. Estimated first charge if you qualify is {estimated} UTC. \
             Our merchant of record checks eligibility and shows the amount before you confirm. \
             If you do not qualify, the first charge is due today.",
            offer.trial_days
        )
    };
    format!(r#"<p class="quote">{amount} USD {period} before tax for {quantity} {seat}{included}.</p><p>{details}</p>"#)
}

pub(super) async fn quote(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HttpResult<Html<String>> {
    let billing = state.billing.clone().ok_or(StatusCode::NOT_FOUND)?;
    let digest = session_digest(&state, &headers)?;
    let owner = state.account(digest).await?;
    let workspace = Uuid::parse_str(&id).map_err(|_| StatusCode::NOT_FOUND)?;
    let clock = now();
    let trials = state.trials;
    let offer = db_result(
        state.db.run(move |conn| offer(conn, &billing, &trials, digest, &owner, &workspace.to_string(), clock)).await,
    )??;
    let (title, summary, button, quote) = if let Some(grant) = offer.grant {
        let plan = if offer.quantity == 1 { "Solo".to_owned() } else { format!("Team with {} seats", offer.quantity) };
        (
            "Start your workspace",
            format!(
                r#"<p class="quote">{plan} · {}</p><p>No card required. You will not be charged.</p>"#,
                grant.term.description()
            ),
            "Start free workspace",
            format!(r#"<input type="hidden" name="quote_id" value="{}">"#, ui::attr(&grant.id)),
        )
    } else {
        let estimated = jiff::Timestamp::from_second(clock + i64::from(offer.trial_days) * DAY)
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .strftime("%d %b %Y");
        ("Confirm your subscription", quote_summary(&offer, estimated, &ui::TERMS), CONTINUE, String::new())
    };
    let csrf = state.csrf_token(&digest);
    let (terms_version, privacy_version) = ui::checkout_versions();
    Ok(page(
        title,
        &format!(
            r#"{summary}
<form action="/workspaces/{workspace}/checkout" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">{quote}
<input type="hidden" name="quantity" value="{quantity}">
<input type="hidden" name="trial_days" value="{trial_days}">
<input type="hidden" name="terms_version" value="{terms_version}">
<input type="hidden" name="privacy_version" value="{privacy_version}">
<p class="agreement">By continuing you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy Policy</a>.</p>
<button type="submit">{button}</button>
</form><p><a href="/">Back to your workspaces</a></p>"#,
            quantity = offer.quantity,
            trial_days = offer.trial_days,
        ),
    ))
}

pub(super) async fn submit(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Form(form): Form<Confirm>,
) -> HttpResult<Response> {
    let billing = state.billing.clone().ok_or(StatusCode::NOT_FOUND)?;
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    state.account(digest).await?;
    // Its page says when the payment has arrived, and then when the workspace is ready.
    let status = ui::status_path(&id);
    let return_url = billing.return_url.join(&status).map_err(|_| StatusCode::NOT_FOUND)?;
    let start = {
        let (billing, trials) = (billing.clone(), state.trials);
        db_result(state.db.run(move |conn| start(conn, &billing, &trials, digest, &id, &form, now())).await)??
    };
    let attempt = match start {
        Start::Comp => return Ok(Redirect::to(&status).into_response()),
        Start::New(attempt) => attempt,
        Start::Resume(url) => return Ok(provider_page(&billing.provider_link(&url, "checkout")?, CONTINUE)),
        Start::Pending => return Err(StatusCode::CONFLICT),
    };
    let remaining = attempt.create_until - now();
    if remaining <= 0 {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let checkout = tokio::time::timeout(
        std::time::Duration::from_secs(remaining as u64),
        billing.provider.create_checkout(super::dodo::CheckoutRequest {
            product: &attempt.product,
            quantity: attempt.quantity,
            // A card trial is the product's own. Say how many days are left of an open one, or none.
            trial_days: (attempt.open_trial || attempt.trial_days == 0).then_some(attempt.trial_days),
            customer: attempt.customer.as_deref(),
            verified_email: attempt.verified_email.as_deref().ok_or(StatusCode::FORBIDDEN)?,
            metadata: attempt.metadata(),
            return_url: &return_url,
        }),
    )
    .await
    .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let env = billing.environment;
    let checkout = match checkout {
        Ok(CheckoutCreation::Created(checkout)) => checkout,
        Ok(CheckoutCreation::Rejected) => {
            db_result(state.db.run(move |conn| reject(conn, env, &attempt)).await)?;
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        Err(_) => return Err(StatusCode::SERVICE_UNAVAILABLE),
    };
    if !super::valid_id(&checkout.session_id) {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let url = checkout.checkout_url.as_deref().and_then(|url| billing.provider_link(url, "checkout").ok());
    let stored = url.as_ref().map(ToString::to_string);
    let saved = db_result(
        state
            .db
            .run(move |conn| {
                Ok(conn.execute(
                    "UPDATE checkout_attempts SET session_id = ?1, checkout_url = ?2
              WHERE environment = ?3 AND id = ?4 AND state = 'open' AND (session_id IS NULL OR session_id = ?1)",
                    params![checkout.session_id, stored, env, attempt.id],
                )? == 1)
            })
            .await,
    )?;
    if !saved {
        return Ok(Redirect::to("/").into_response());
    }
    Ok(provider_page(&url.ok_or(StatusCode::BAD_GATEWAY)?, CONTINUE))
}

pub(super) async fn cancel_reservation(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Form(form): Form<crate::LogoutForm>,
) -> HttpResult<Redirect> {
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    state.account(digest).await?;
    db_result(state.db.run(move |conn| cancel(conn, digest, &id, now())).await)??;
    Ok(Redirect::to("/"))
}

fn cancel(conn: &mut Connection, digest: [u8; 32], id: &str, clock: i64) -> Result<HttpResult<()>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(owner) = crate::db::session_owner(&tx, digest, clock)? else {
        return Ok(Err(StatusCode::UNAUTHORIZED));
    };
    // Use the same expiry status and release the same row as a lapsed hold. Keep
    // the workspace ID for audit, provider lookups and late deliveries.
    let changed = tx.execute(
        "UPDATE workspaces SET access_state = 'reservation_expired'
         WHERE id = ?1 AND owner_id = ?2 AND access_state = 'pending_checkout'
           AND billing_state = 'unbilled' AND billing_access_until IS NULL
           AND slug IS NULL AND observed_state = 'unprovisioned' AND generation = 1
           AND EXISTS (SELECT 1 FROM slug_reservations WHERE workspace_id = ?1
             AND (expires_at > ?3 OR EXISTS (SELECT 1 FROM checkout_attempts WHERE workspace_id = ?1 AND state = 'open')))
           AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE workspace_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM checkout_attempts WHERE workspace_id = ?1 AND state = 'bound')
           AND NOT EXISTS (SELECT 1 FROM comp_grants WHERE workspace_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM resources WHERE workspace_id = ?1)
           AND NOT EXISTS (SELECT 1 FROM jobs WHERE workspace_id = ?1 AND action = 'provision')",
        params![id, owner, clock],
    )?;
    if changed != 1 {
        return Ok(Err(StatusCode::CONFLICT));
    }
    let attempt: Option<String> = tx
        .query_row("SELECT id FROM checkout_attempts WHERE workspace_id = ?1 AND state = 'open'", [id], |row| {
            row.get(0)
        })
        .optional()?;
    if let Some(attempt) = attempt {
        reconcile::close_attempt(&tx, &attempt)?;
    }
    tx.execute("DELETE FROM slug_reservations WHERE workspace_id = ?1", [id])?;
    crate::db::audit(&tx, &owner, Some(id), "workspace.reservation_cancelled", clock)?;
    tx.commit()?;
    Ok(Ok(()))
}

fn reject(conn: &mut Connection, env: &str, attempt: &Attempt) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let closed = tx.execute(
        "UPDATE checkout_attempts SET state = 'closed', checkout_url = NULL
          WHERE environment = ?1 AND id = ?2 AND state = 'open' AND session_id IS NULL",
        params![env, attempt.id],
    )?;
    if closed == 1 {
        tx.execute("DELETE FROM owner_trials WHERE attempt_id = ?1 AND consumed = 0", [&attempt.id])?;
        tx.execute(
            "UPDATE workspace_invites SET used_at = NULL
              WHERE id = (SELECT invite_id FROM slug_reservations WHERE workspace_id = ?1)",
            [&attempt.workspace],
        )?;
        tx.execute("DELETE FROM slug_reservations WHERE workspace_id = ?1", [&attempt.workspace])?;
        tx.execute(
            "DELETE FROM jobs WHERE environment = ?1 AND action = 'checkout' AND reference = ?2",
            params![env, attempt.id],
        )?;
        crate::db::audit(&tx, &attempt.owner, Some(&attempt.workspace), "billing.checkout_rejected", now())?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn portal_form(workspace: &str, csrf: &str) -> String {
    format!(
        r#"<form action="/workspaces/{}/billing-portal" method="post">
<input type="hidden" name="csrf_token" value="{csrf}"><button type="submit">Manage billing</button></form>"#,
        crate::ui::attr(workspace)
    )
}

pub(super) async fn portal_page(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
) -> HttpResult<Response> {
    let billing = state.billing.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    let digest = match session_digest(&state, &headers) {
        Ok(digest) => digest,
        Err(StatusCode::UNAUTHORIZED) => return Ok(Redirect::to("/").into_response()),
        Err(status) => return Err(status),
    };
    let owner = match state.account(digest).await {
        Ok(owner) => owner,
        Err(StatusCode::UNAUTHORIZED) => return Ok(Redirect::to("/").into_response()),
        Err(status) => return Err(status),
    };
    portal_customer(&state, billing.environment, workspace.clone(), owner).await?;
    Ok(page(
        "Manage billing",
        &format!(
            r#"<p>Open the billing portal with our merchant of record.</p>{}<p><a href="/">Back to your workspaces</a></p>"#,
            portal_form(&workspace, &state.csrf_token(&digest))
        ),
    )
    .into_response())
}

pub(super) async fn portal(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Form(form): Form<crate::LogoutForm>,
) -> HttpResult<Response> {
    let billing = state.billing.clone().ok_or(StatusCode::NOT_FOUND)?;
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    let owner = state.account(digest).await?;
    let customer = portal_customer(&state, billing.environment, workspace, owner).await?;
    let link =
        billing.provider.portal(&customer, &billing.return_url).await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(provider_page(&billing.provider_link(&link, "customer")?, CONTINUE))
}

async fn portal_customer(state: &Dashboard, env: &'static str, workspace: String, owner: String) -> HttpResult<String> {
    db_result(
        state
            .db
            .run(move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT s.customer_id FROM subscriptions s JOIN workspaces w ON w.id = s.workspace_id
               JOIN billing_customers c ON c.environment = s.environment AND c.owner_id = w.owner_id
                  AND c.customer_id = s.customer_id
              WHERE s.environment = ?1 AND s.workspace_id = ?2 AND s.current = 1 AND w.owner_id = ?3
                    AND w.access_state NOT IN ('deleting', 'deleted')",
                        params![env, workspace, owner],
                        |row| row.get(0),
                    )
                    .optional()?)
            })
            .await,
    )?
    .ok_or(StatusCode::NOT_FOUND)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_reflects_the_supplied_plan_terms() {
        let offer = Offer {
            grant: None,
            generation: 1,
            product: "test".into(),
            quantity: 2,
            amount: 5000,
            trial_days: 7,
            open_trial: false,
            customer: None,
        };
        let terms = ui::PlanTerms { cadence: "yearly", owner_counts_as_seat: false };
        let summary = quote_summary(&offer, "12 Jan 2027", &terms);
        assert!(summary.contains("USD yearly before tax for 2 seats."));
        assert!(!summary.contains("including the owner"));
        assert!(summary.contains("7-day trial requires a card"));
    }
}
