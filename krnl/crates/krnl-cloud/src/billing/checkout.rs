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
    dodo::{CheckoutCreation, CheckoutPaymentBatch, SubscriptionBatch},
    queue, Billing, DAY,
};
use crate::db::Plan;
use crate::policy::{SOLO_MONTHLY_USD_CENTS, TEAM_MONTHLY_USD_CENTS_PER_SEAT, TRIAL_DAYS};
use crate::{db_result, now, page, session_digest, Dashboard, HttpResult};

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
    pub trial_days: u32,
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
             WHERE id = ?1 AND state = 'open' AND subscription_scan_page IS ?4",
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
             WHERE id = ?1 AND state = 'open' AND session_id IS NULL AND payment_scan_page = ?3",
            params![self.id, next_page, self.payment_scan_page],
        )?;
        Ok(())
    }
}

const ATTEMPT_COLUMNS: &str = "
    SELECT id, workspace_id, owner_id, generation, product_id, quantity, amount,
           trial_days, expected_customer, created_at, session_id, checkout_url, state, verified_email, create_until,
           payment_scan_page, subscription_scan_page, subscription_scan_match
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
    })
}

pub(super) fn attempt(conn: &Connection, env: &str, id: &str) -> Result<Option<Attempt>> {
    Ok(conn.query_row(&format!("{ATTEMPT_COLUMNS} AND id = ?2"), params![env, id], attempt_row).optional()?)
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
    generation: i64,
    product: String,
    quantity: u32,
    amount: i64,
    trial_days: u32,
    customer: Option<String>,
}

fn offer(conn: &Connection, billing: &Billing, owner: &str, workspace: &str, clock: i64) -> Result<HttpResult<Offer>> {
    let Some((plan, quantity, generation, access, reserved)) = conn
        .query_row(
            "SELECT plan, seats, generation, access_state,
                    EXISTS (SELECT 1 FROM slug_reservations WHERE workspace_id = w.id AND expires_at > ?3)
               FROM workspaces w WHERE id = ?1 AND owner_id = ?2 AND access_state NOT IN ('deleting', 'deleted')",
            params![workspace, owner, clock],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, bool>(4)?,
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
        && !(reserved && access == "pending_checkout"
            || access == "suspended" && matches!(prior.as_deref(), Some("cancelled" | "expired" | "failed")))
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
    let customer = customer(conn, env, owner)?;
    let trial_claimed: bool =
        conn.query_row("SELECT EXISTS (SELECT 1 FROM owner_trials WHERE owner_id = ?1)", [owner], |r| r.get(0))?;
    let trial_days = if let Some(attempt) = existing {
        if attempt.product != *product || attempt.quantity != quantity || attempt.generation != generation {
            return Ok(Err(StatusCode::CONFLICT));
        }
        attempt.trial_days
    } else if prior.is_none() && !trial_claimed {
        TRIAL_DAYS
    } else {
        0
    };
    Ok(Ok(Offer { generation, product: product.clone(), quantity, amount, trial_days, customer }))
}

enum Start {
    New(Box<Attempt>),
    Resume(String),
    Pending,
}

fn start(
    conn: &mut Connection,
    billing: &Billing,
    digest: [u8; 32],
    workspace: &str,
    form: &Confirm,
    clock: i64,
) -> Result<HttpResult<Start>> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(owner) = crate::db::session_owner(&tx, digest, clock)? else {
        return Ok(Err(StatusCode::UNAUTHORIZED));
    };
    let email: Option<String> =
        tx.query_row("SELECT verified_email FROM dashboard_sessions WHERE digest = ?1", [digest], |row| row.get(0))?;
    let Some(email) = email.as_deref().and_then(crate::invites::normalise_email) else {
        return Ok(Err(StatusCode::FORBIDDEN));
    };
    let offer = match offer(&tx, billing, &owner, workspace, clock)? {
        Ok(offer) => offer,
        Err(status) => return Ok(Err(status)),
    };
    if offer.trial_days != form.trial_days || offer.quantity != form.quantity {
        return Ok(Err(StatusCode::CONFLICT));
    }
    let env = billing.environment;
    if let Some(attempt) = open_attempt(&tx, env, workspace)? {
        let resume = attempt
            .url
            .filter(|_| attempt.verified_email.as_ref() == Some(&email) && clock < attempt.created_at + SESSION_TTL);
        return Ok(Ok(resume.map_or(Start::Pending, Start::Resume)));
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
                                        quantity, amount, trial_days, expected_customer, created_at, state, verified_email, create_until)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'open', ?12, ?13)",
        params![
            attempt.id,
            attempt.workspace,
            attempt.owner,
            env,
            attempt.generation,
            attempt.product,
            attempt.quantity,
            attempt.amount,
            attempt.trial_days,
            attempt.customer,
            clock,
            attempt.verified_email,
            attempt.create_until
        ],
    )?;
    if attempt.trial_days != 0 {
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
    quantity: u32,
    trial_days: u32,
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
    let offer =
        db_result(state.db.run(move |conn| offer(conn, &billing, &owner, &workspace.to_string(), clock)).await)??;
    let estimated = jiff::Timestamp::from_second(clock + i64::from(offer.trial_days) * DAY)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .strftime("%d %b %Y");
    let amount = format!("${}.{:02}", offer.amount / 100, offer.amount % 100);
    let terms = if offer.trial_days == 0 {
        format!("<p>If you complete checkout today, your estimated first charge is {estimated} UTC.</p>")
    } else {
        format!(
            "<p>The 14-day trial requires a card. Estimated first charge if you qualify is {estimated} UTC. \
             Dodo Payments checks eligibility and shows the amount before you confirm. \
             If you have already used this product's trial, the first charge is due today.</p>"
        )
    };
    let csrf = state.csrf_token(&digest);
    let seat = if offer.quantity == 1 { "seat" } else { "seats" };
    Ok(page(&format!(
        r#"<h1>Confirm your subscription</h1>
<p>{amount} USD per month before tax for {quantity} {seat}, including the owner.</p>
{terms}
<form action="/workspaces/{workspace}/checkout" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
<input type="hidden" name="quantity" value="{quantity}">
<input type="hidden" name="trial_days" value="{trial_days}">
<button type="submit">Continue to Dodo Payments</button>
</form><p><a href="/">Back to your workspaces</a></p>"#,
        quantity = offer.quantity,
        trial_days = offer.trial_days,
    )))
}

pub(super) async fn submit(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Form(form): Form<Confirm>,
) -> HttpResult<Redirect> {
    let billing = state.billing.clone().ok_or(StatusCode::NOT_FOUND)?;
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    state.account(digest).await?;
    let start = {
        let billing = billing.clone();
        db_result(state.db.run(move |conn| start(conn, &billing, digest, &id, &form, now())).await)??
    };
    let attempt = match start {
        Start::New(attempt) => attempt,
        Start::Resume(url) => return Ok(Redirect::to(billing.provider_link(&url, "checkout")?.as_str())),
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
            trial_days: attempt.trial_days,
            customer: attempt.customer.as_deref(),
            verified_email: attempt.verified_email.as_deref().ok_or(StatusCode::FORBIDDEN)?,
            metadata: attempt.metadata(),
            return_url: &billing.return_url,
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
        return Ok(Redirect::to("/"));
    }
    Ok(Redirect::to(url.ok_or(StatusCode::BAD_GATEWAY)?.as_str()))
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
        crate::escape_html(workspace).replace('"', "&quot;")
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
    Ok(page(&format!("<h1>Manage billing</h1>{}", portal_form(&workspace, &state.csrf_token(&digest)))).into_response())
}

pub(super) async fn portal(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(workspace): Path<String>,
    Form(form): Form<crate::LogoutForm>,
) -> HttpResult<Redirect> {
    let billing = state.billing.clone().ok_or(StatusCode::NOT_FOUND)?;
    let digest = session_digest(&state, &headers)?;
    state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    let owner = state.account(digest).await?;
    let customer = portal_customer(&state, billing.environment, workspace, owner).await?;
    let link =
        billing.provider.portal(&customer, &billing.return_url).await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(Redirect::to(billing.provider_link(&link, "customer")?.as_str()))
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
