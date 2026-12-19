mod checkout;
mod dodo;
pub(crate) mod queue;
mod reconcile;

#[cfg(test)]
pub(crate) mod tests;

use std::sync::Arc;

use anyhow::{ensure, Result};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::routing::{get, post};
use axum::Router;
use krnl_store::rusqlite::{params, TransactionBehavior};
use serde::{Deserialize, Serialize};
use standardwebhooks::{Webhook, HEADER_WEBHOOK_ID, HEADER_WEBHOOK_SIGNATURE, HEADER_WEBHOOK_TIMESTAMP};
use url::Url;
use zeroize::Zeroizing;

pub(crate) use self::checkout::portal_form;
use self::dodo::{Customer, Dodo, HttpDodo, Metadata};
use crate::{db_result, now, required, Dashboard, HttpResult};

const DAY: i64 = 86_400;
pub(crate) const CHECKOUT_TTL: i64 = checkout::SESSION_TTL;

pub(crate) struct Billing {
    pub(crate) environment: &'static str,
    provider: Arc<dyn Dodo>,
    verifier: Webhook,
    return_url: Url,
    solo: String,
    team: String,
    loopback: Option<url::Origin>,
}

impl Billing {
    pub(crate) fn read(get: &impl Fn(&str) -> Option<String>, callback: &Url) -> Result<Option<Arc<Self>>> {
        let (environment, prefix, host) = match get("KRNL_CLOUD_DODO_MODE").as_deref() {
            None => return Ok(None),
            Some("test") => ("test", "KRNL_CLOUD_DODO_TEST_", "test.dodopayments.com"),
            Some("live") => ("live", "KRNL_CLOUD_DODO_LIVE_", "live.dodopayments.com"),
            _ => anyhow::bail!("KRNL_CLOUD_DODO_MODE must be test or live"),
        };
        let read = |suffix| required(get, &format!("{prefix}{suffix}"));
        let base = Url::parse(&read("BASE_URL")?).map_err(|_| anyhow::anyhow!("invalid Dodo API base URL"))?;
        let loopback = environment == "test" && matches!(base.host_str(), Some("127.0.0.1" | "[::1]"));
        ensure!(
            (loopback && matches!(base.scheme(), "http" | "https")
                || base.scheme() == "https" && base.host_str() == Some(host) && base.port().is_none())
                && base.path() == "/"
                && clean_authority(&base)
                && base.query().is_none()
                && base.fragment().is_none(),
            "Dodo API base URL does not match the configured environment"
        );
        let secret = Zeroizing::new(read("WEBHOOK_SECRET")?);
        let verifier = Webhook::new(&secret).map_err(|_| anyhow::anyhow!("invalid Dodo webhook secret"))?;
        let key = read("API_KEY")?;
        ensure!(
            loopback || key.starts_with(&format!("dodo_{environment}_")),
            "Dodo API key does not match the configured environment"
        );
        let solo = read("SOLO_PRODUCT_ID")?;
        let team = read("TEAM_PRODUCT_ID")?;
        ensure!(valid_id(&solo) && valid_id(&team) && solo != team, "Dodo needs distinct Solo and Team product IDs");
        let return_url = callback.join("/")?;
        let loopback = loopback.then(|| base.origin());
        Ok(Some(Arc::new(Self {
            environment,
            provider: Arc::new(HttpDodo::new(base, key)?),
            verifier,
            return_url,
            solo,
            team,
            loopback,
        })))
    }

    pub(crate) fn pin_environment(&self, db: &crate::db::ControlDb) -> Result<()> {
        db.with_connection(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO billing_installation (singleton, environment) VALUES (1, ?1)
                 ON CONFLICT(singleton) DO NOTHING",
                [self.environment],
            )?;
            let environment: String =
                tx.query_row("SELECT environment FROM billing_installation WHERE singleton = 1", [], |row| row.get(0))?;
            ensure!(environment == self.environment, "Dodo test and live modes need separate control databases");
            tx.commit()?;
            Ok(())
        })
    }

    fn provider_link(&self, text: &str, service: &str) -> HttpResult<Url> {
        let url = Url::parse(text).map_err(|_| StatusCode::BAD_GATEWAY)?;
        let host = self.redirect_host(service);
        let provider = url.scheme() == "https" && url.port().is_none() && url.host_str() == Some(&host);
        let local = self.loopback.as_ref().is_some_and(|origin| *origin == url.origin());
        if !(clean_authority(&url) && (provider || local) && HeaderValue::from_str(url.as_str()).is_ok()) {
            return Err(StatusCode::BAD_GATEWAY);
        }
        Ok(url)
    }

    fn redirect_host(&self, service: &str) -> String {
        let prefix = if self.environment == "test" { "test." } else { "" };
        format!("{prefix}{service}.dodopayments.com")
    }

    pub(crate) fn form_targets(&self, service: &str) -> String {
        let mut targets = format!(" https://{}", self.redirect_host(service));
        if let Some(origin) = &self.loopback {
            targets.push(' ');
            targets.push_str(&origin.ascii_serialization());
        }
        targets
    }

    pub(crate) async fn cancel_workspace(
        &self,
        db: &crate::db::ControlDb,
        job: &queue::Job,
        clock: impl Fn() -> i64 + Copy + Send + Sync + 'static,
    ) -> Result<bool> {
        use krnl_store::rusqlite::params;
        let env = self.environment;
        let now = clock();
        let workspace = job.reference.clone();
        let id = workspace.clone();
        let (mut ids, attempt) = db
            .run(move |conn| {
                let mut statement = conn.prepare(
                    "SELECT subscription_id FROM subscriptions WHERE workspace_id = ?1 AND environment = ?2",
                )?;
                let rows = statement.query_map(params![id, env], |row| row.get::<_, String>(0))?;
                Ok((rows.collect::<krnl_store::rusqlite::Result<Vec<_>>>()?, checkout::open_attempt(conn, env, &id)?))
            })
            .await?;
        let mut checkout_resolved = attempt.is_none();
        let mut sub_scan_update: Option<Option<u64>> = None;
        let mut next_page = None;
        let mut continue_scan = false;
        if let Some(attempt) = &attempt {
            if let Some(matched) = &attempt.subscription_scan_match {
                ids.push(matched.clone());
            }
            if attempt.subscription_scan_page.is_some() {
                let batch = attempt.scan_subscriptions(self).await?;
                ids.extend(
                    batch
                        .subscriptions
                        .into_iter()
                        .filter(|sub| sub.metadata.matches(&workspace, &attempt.id))
                        .map(|sub| sub.subscription_id),
                );
                if let Some(next) = batch.next_page {
                    sub_scan_update = Some(Some(next));
                    continue_scan = true;
                    checkout_resolved = true;
                }
            }
            if !continue_scan {
                checkout_resolved = if let Some(session) = &attempt.session {
                    let checkout = self.provider.checkout(session).await?;
                    ensure!(checkout.id == *session, "Dodo checkout has a different session binding");
                    let expired = checkout.created_at.as_second() + CHECKOUT_TTL <= now;
                    let resolved = match checkout.payment_id {
                        Some(id) => {
                            ensure!(valid_id(&id), "invalid Dodo checkout payment binding");
                            let payment = self.provider.payment(&id).await?;
                            ensure!(
                                payment.payment_id == id && payment.checkout_session_id.as_ref() == Some(session),
                                "Dodo payment has a different checkout binding"
                            );
                            if let Some(subscription) = payment.subscription_id {
                                ids.push(subscription);
                                true
                            } else {
                                expired
                                    && matches!(payment.status.as_deref(), Some("failed" | "cancelled"))
                                    && matches!(checkout.payment_status.as_deref(), Some("failed" | "cancelled"))
                            }
                        }
                        None => {
                            expired && matches!(checkout.payment_status.as_deref(), None | Some("failed" | "cancelled"))
                        }
                    };
                    if !resolved && attempt.subscription_scan_page != Some(0) {
                        sub_scan_update = Some(Some(0));
                    }
                    resolved
                } else if now >= attempt.payment_scan_end() {
                    if attempt.subscription_scan_page.is_some() {
                        sub_scan_update = Some(None);
                    }
                    let page = attempt.scan_payments(self).await?;
                    next_page = page.next_page;
                    let mut settled = true;
                    for payment in page.payments {
                        if let Some(subscription) = payment.subscription_id {
                            ids.push(subscription);
                        } else {
                            settled &= payment.failed_without_subscription();
                        }
                    }
                    if settled && next_page.is_some() {
                        continue_scan = true;
                    }
                    settled
                } else {
                    if attempt.subscription_scan_page != Some(0) {
                        sub_scan_update = Some(Some(0));
                    }
                    false
                };
            }
        }
        ids.sort();
        ids.dedup();
        let mut confirmed = Vec::new();
        for id in ids {
            let status = self.cancel_subscription(&workspace, &id).await?;
            confirmed.push((id, status));
        }
        let job_id = job.id;
        let token = job.token.clone();
        if !checkout_resolved {
            if !confirmed.is_empty() || sub_scan_update.is_some() {
                db.run(move |conn| {
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    if !queue::lease_held(&tx, job_id, &token, clock())? {
                        return Ok(());
                    }
                    for (id, status) in confirmed {
                        tx.execute(
                            "UPDATE subscriptions SET state = ?3 WHERE environment = ?1 AND subscription_id = ?2",
                            params![env, id, status],
                        )?;
                    }
                    if let (Some(attempt), Some(next_sub)) = (attempt, sub_scan_update) {
                        attempt.set_subscription_scan(&tx, next_sub, None)?;
                    }
                    tx.commit()?;
                    Ok(())
                })
                .await?;
            }
            anyhow::bail!("workspace checkout is still settling");
        }
        db.run(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !queue::lease_held(&tx, job_id, &token, clock())? {
                return Ok(false);
            }
            for (id, status) in confirmed {
                tx.execute(
                    "UPDATE subscriptions SET state = ?3 WHERE environment = ?1 AND subscription_id = ?2",
                    params![env, id, status],
                )?;
            }
            if let Some(attempt) = attempt {
                if let Some(next_sub) = sub_scan_update {
                    attempt.set_subscription_scan(&tx, next_sub, None)?;
                }
                if let Some(next_page) = next_page {
                    attempt.advance_payment_scan(&tx, next_page)?;
                } else if !continue_scan
                    && tx.execute(
                        "UPDATE checkout_attempts SET state = 'closed', checkout_url = NULL
                         WHERE id = ?1 AND state = 'open' AND session_id IS ?2",
                        params![attempt.id, attempt.session],
                    )? == 0
                {
                    return Ok(false);
                }
            }
            tx.commit()?;
            Ok(!continue_scan)
        })
        .await
    }

    async fn cancel_subscription(&self, workspace: &str, id: &str) -> Result<&'static str> {
        ensure!(valid_id(id), "invalid Dodo subscription binding");
        let verify_binding = |sub: &dodo::Subscription| {
            ensure!(
                sub.reference.subscription_id == id
                    && sub.reference.metadata.workspace_id.as_deref() == Some(workspace),
                "Dodo subscription has a different workspace binding"
            );
            Ok(())
        };
        let mut sub = self.provider.subscription(id).await?;
        verify_binding(&sub)?;
        if !sub.status.is_terminal() {
            let cancellation = self.provider.cancel_subscription(id).await;
            sub = self.provider.subscription(id).await?;
            verify_binding(&sub)?;
            if !sub.status.is_terminal() {
                cancellation?;
                anyhow::bail!("Dodo cancellation has not settled");
            }
        }
        Ok(sub.status.name())
    }

    pub(crate) async fn run(
        self: Arc<Self>,
        db: crate::db::ControlDb,
        provisioning: Option<Arc<crate::provisioning::Worker>>,
        gateway: Arc<crate::gateway::Gateway>,
    ) {
        queue::run(db, self, provisioning, gateway).await;
    }
}

fn clean_authority(url: &Url) -> bool {
    url.has_host() && url.username().is_empty() && url.password().is_none()
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub(crate) fn routes() -> Router<Arc<Dashboard>> {
    Router::new()
        .route("/workspaces/{id}/checkout", get(checkout::quote).post(checkout::submit))
        .route("/workspaces/{id}/billing-portal", get(checkout::portal_page).post(checkout::portal))
        .layer(axum::extract::DefaultBodyLimit::max(8 * 1024))
        .route("/webhooks/dodo", post(webhook).layer(axum::extract::DefaultBodyLimit::max(256 * 1024)))
}

#[derive(Deserialize)]
struct WebhookPayload {
    #[serde(rename = "type")]
    kind: String,
    timestamp: jiff::Timestamp,
    data: WebhookData,
}

#[derive(Default, Deserialize)]
struct WebhookData {
    #[serde(default)]
    metadata: Metadata,
    subscription_id: Option<String>,
    customer: Option<Customer>,
    product_id: Option<String>,
    quantity: Option<u32>,
    payment_id: Option<String>,
    refund_id: Option<String>,
    past_due_ends_at: Option<jiff::Timestamp>,
    status: Option<String>,
    next_billing_date: Option<jiff::Timestamp>,
}

// Store the minimum needed to bind a delivery and verify it against the API.
#[derive(Deserialize, Serialize)]
struct Event {
    kind: String,
    occurred_at: i64,
    metadata: Metadata,
    subscription: Option<String>,
    customer: Option<String>,
    product: Option<String>,
    quantity: Option<u32>,
    payment: Option<String>,
    refund: Option<String>,
    grace_end: Option<i64>,
    subscription_status: Option<String>,
    next_billing: Option<i64>,
}

async fn webhook(State(state): State<Arc<Dashboard>>, headers: HeaderMap, body: Bytes) -> HttpResult<StatusCode> {
    let billing = state.billing.as_ref().ok_or(StatusCode::NOT_FOUND)?;
    for header in [HEADER_WEBHOOK_ID, HEADER_WEBHOOK_TIMESTAMP, HEADER_WEBHOOK_SIGNATURE] {
        if headers.get_all(header).iter().count() != 1 {
            return Err(StatusCode::UNAUTHORIZED);
        }
    }
    let clock = now();
    billing.verifier.verify_with_timestamp(&body, &headers, clock).map_err(|_| StatusCode::UNAUTHORIZED)?;
    let id = headers[HEADER_WEBHOOK_ID].to_str().map_err(|_| StatusCode::BAD_REQUEST)?.to_owned();
    if !valid_id(&id) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let env = billing.environment;
    let payload: WebhookPayload = serde_json::from_slice(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let data = payload.data;
    let event = Event {
        kind: payload.kind,
        occurred_at: payload.timestamp.as_second(),
        metadata: data.metadata,
        subscription: data.subscription_id,
        customer: data.customer.map(|customer| customer.customer_id),
        product: data.product_id,
        quantity: data.quantity,
        payment: data.payment_id,
        refund: data.refund_id,
        grace_end: data.past_due_ends_at.map(|date| date.as_second()),
        subscription_status: data.status,
        next_billing: data.next_billing_date.map(|date| date.as_second()),
    };
    db_result(
        state
            .db
            .run(move |conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let details = serde_json::to_string(&event)?;
                if tx.execute(
                    "INSERT INTO webhook_inbox (environment, delivery_id, event_type, received_at, details)
             VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(environment, delivery_id) DO NOTHING",
                    params![env, id, event.kind, clock, details],
                )? == 1
                {
                    use krnl_store::rusqlite::OptionalExtension as _;
                    let workspace: Option<(String, i64)> = tx
                        .query_row(
                            "SELECT w.id, w.generation FROM workspaces w
                             WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.environment = ?1
                                           AND s.subscription_id = ?2 AND s.workspace_id = w.id)
                                OR EXISTS (SELECT 1 FROM checkout_attempts a WHERE a.environment = ?1
                                           AND a.id = ?3 AND a.workspace_id = w.id AND w.id = ?4)
                             ORDER BY EXISTS (SELECT 1 FROM subscriptions s WHERE s.environment = ?1
                                           AND s.subscription_id = ?2 AND s.workspace_id = w.id) DESC LIMIT 1",
                            params![
                                env,
                                event.subscription,
                                event.metadata.checkout_attempt_id,
                                event.metadata.workspace_id
                            ],
                            |row| Ok((row.get(0)?, row.get(1)?)),
                        )
                        .optional()?;
                    queue::enqueue(
                        &tx,
                        env,
                        "webhook",
                        &id,
                        workspace.as_ref().map(|(id, gen)| (id.as_str(), *gen)),
                        clock,
                    )?;
                }
                tx.commit()?;
                Ok(())
            })
            .await,
    )?;
    Ok(StatusCode::NO_CONTENT)
}
