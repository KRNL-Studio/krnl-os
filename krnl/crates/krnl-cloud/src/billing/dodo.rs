use std::time::Duration;

use anyhow::{ensure, Context, Result};
use async_trait::async_trait;
use jiff::Timestamp;
use reqwest::{Client, Method, RequestBuilder};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use url::Url;
use zeroize::Zeroizing;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub(super) struct Metadata {
    pub workspace_id: Option<String>,
    pub checkout_attempt_id: Option<String>,
}

impl Metadata {
    pub fn matches(&self, workspace: &str, attempt: &str) -> bool {
        self.workspace_id.as_deref() == Some(workspace) && self.checkout_attempt_id.as_deref() == Some(attempt)
    }
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Customer {
    pub customer_id: String,
    pub email: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Checkout {
    pub session_id: String,
    pub checkout_url: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CheckoutStatus {
    pub id: String,
    pub created_at: Timestamp,
    pub payment_id: Option<String>,
    pub payment_status: Option<String>,
}

pub(super) struct CheckoutRequest<'a> {
    pub product: &'a str,
    pub quantity: u32,
    /// `None` leaves the product's own trial in place.
    pub trial_days: Option<u32>,
    pub customer: Option<&'a str>,
    pub verified_email: &'a str,
    pub metadata: Metadata,
    pub return_url: &'a Url,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct SubscriptionRef {
    pub subscription_id: String,
    #[serde(default)]
    pub metadata: Metadata,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Subscription {
    #[serde(flatten)]
    pub reference: SubscriptionRef,
    pub customer: Customer,
    pub product_id: String,
    pub quantity: u32,
    pub currency: String,
    pub recurring_pre_tax_amount: i64,
    pub payment_frequency_count: u32,
    pub payment_frequency_interval: String,
    pub created_at: Timestamp,
    pub next_billing_date: Timestamp,
    pub cancelled_at: Option<Timestamp>,
    pub trial_period_days: u32,
    pub payment_method_id: Option<String>,
    pub cancel_at_next_billing_date: bool,
    pub status: Status,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Pending,
    Active,
    OnHold,
    Paused,
    Cancelled,
    Failed,
    Expired,
    PastDue,
}

impl Status {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Cancelled | Self::Failed | Self::Expired)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Active => "active",
            Self::OnHold => "on_hold",
            Self::Paused => "paused",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
            Self::Expired => "expired",
            Self::PastDue => "past_due",
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct ServicePeriod {
    pub subscription_id: String,
    pub starts_at: Timestamp,
    pub ends_at: Timestamp,
    pub proration_factor: String,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Payment {
    pub payment_id: String,
    pub customer: Customer,
    pub subscription_id: Option<String>,
    pub checkout_session_id: Option<String>,
    pub invoice_id: Option<String>,
    pub total_amount: i64,
    pub charge_type: Option<String>,
    pub created_at: Option<Timestamp>,
    pub refund_status: Option<String>,
    pub currency: String,
    pub status: Option<String>,
    pub payment_method: Option<String>,
    pub service_periods: Vec<ServicePeriod>,
    #[serde(default)]
    pub metadata: Metadata,
}

impl Payment {
    pub fn is_settled(&self) -> bool {
        matches!(self.status.as_deref(), Some("succeeded" | "failed" | "cancelled"))
    }

    pub fn belongs_to(&self, sub: &Subscription) -> bool {
        self.subscription_id.as_deref() == Some(&sub.reference.subscription_id)
            && self.customer.customer_id == sub.customer.customer_id
    }
}

#[derive(Deserialize)]
pub(super) struct CheckoutPayment {
    pub payment_id: Option<String>,
    pub customer: Customer,
    pub subscription_id: Option<String>,
    pub status: Option<String>,
    #[serde(default)]
    pub metadata: Metadata,
}

impl CheckoutPayment {
    pub fn failed_without_subscription(&self) -> bool {
        self.subscription_id.is_none() && matches!(self.status.as_deref(), Some("failed" | "cancelled"))
    }
}

pub(super) struct CheckoutPaymentBatch {
    pub payments: Vec<CheckoutPayment>,
    pub next_page: Option<u64>,
}

pub(super) struct SubscriptionBatch {
    pub subscriptions: Vec<SubscriptionRef>,
    pub next_page: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Refund {
    pub refund_id: String,
    pub payment_id: String,
    pub customer: Customer,
    pub status: String,
    pub amount: Option<i64>,
    pub currency: Option<String>,
}

#[async_trait]
pub(super) trait Dodo: Send + Sync {
    async fn create_checkout(&self, request: CheckoutRequest<'_>) -> Result<CheckoutCreation>;
    async fn checkout(&self, id: &str) -> Result<CheckoutStatus>;
    async fn find_subscriptions(
        &self,
        since: i64,
        product: &str,
        customer: Option<&str>,
        metadata: &Metadata,
        first_page: u64,
    ) -> Result<SubscriptionBatch>;
    async fn subscription(&self, id: &str) -> Result<Subscription>;
    async fn cancel_subscription(&self, id: &str) -> Result<()>;
    async fn payments(&self, subscription: &str) -> Result<Vec<Payment>>;
    async fn find_checkout_payments(
        &self,
        since: i64,
        until: i64,
        customer: Option<&str>,
        metadata: &Metadata,
        first_page: u64,
    ) -> Result<CheckoutPaymentBatch>;
    async fn payment(&self, id: &str) -> Result<Payment>;
    async fn refund(&self, id: &str) -> Result<Refund>;
    async fn portal(&self, customer: &str, return_url: &Url) -> Result<String>;
}

pub(super) enum CheckoutCreation {
    Created(Checkout),
    Rejected,
}

pub(super) struct HttpDodo {
    client: Client,
    base: Url,
    key: Zeroizing<String>,
}

const PAGE_SIZE: usize = 100;

#[derive(Deserialize)]
struct Page<T> {
    items: Vec<T>,
}

impl HttpDodo {
    pub fn new(base: Url, key: String) -> Result<Self> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()
            .map_err(|_| anyhow::anyhow!("could not initialise the Dodo HTTP client"))?;
        Ok(Self { client, base, key: Zeroizing::new(key) })
    }

    fn request(&self, method: Method, segments: &[&str]) -> Result<RequestBuilder> {
        let mut url = self.base.clone();
        url.path_segments_mut().map_err(|_| anyhow::anyhow!("invalid Dodo base URL"))?.pop_if_empty().extend(segments);
        Ok(self.client.request(method, url).bearer_auth(self.key.as_str()))
    }

    async fn send<T: DeserializeOwned>(&self, request: RequestBuilder) -> Result<T> {
        let response = request.send().await.map_err(reqwest::Error::without_url)?;
        let response = response.error_for_status().map_err(reqwest::Error::without_url)?;
        ensure!(response.status().is_success(), "Dodo returned HTTP {}", response.status());
        response.json().await.map_err(|_| anyhow::anyhow!("invalid Dodo response"))
    }

    async fn page<T: DeserializeOwned>(&self, path: &str, filters: &[(&str, &str)], page: u64) -> Result<Vec<T>> {
        let response: Page<T> = self
            .send(
                self.request(Method::GET, &[path])?
                    .query(filters)
                    .query(&[("page_size", PAGE_SIZE as u64), ("page_number", page)]),
            )
            .await?;
        Ok(response.items)
    }

    async fn list<T: DeserializeOwned>(&self, path: &str, filters: &[(&str, &str)]) -> Result<Vec<T>> {
        let mut items = Vec::new();
        for page in 0..20 {
            let page = self.page(path, filters, page).await?;
            let has_more = page.len() >= PAGE_SIZE;
            items.extend(page);
            if !has_more {
                return Ok(items);
            }
        }
        anyhow::bail!("Dodo list exceeded the reconciliation page limit")
    }
}

#[async_trait]
impl Dodo for HttpDodo {
    async fn create_checkout(&self, request: CheckoutRequest<'_>) -> Result<CheckoutCreation> {
        let mut body = json!({
            "product_cart": [{ "product_id": request.product, "quantity": request.quantity }],
            "metadata": request.metadata,
            "return_url": request.return_url.as_str(),
            "billing_currency": "USD",
            "allowed_payment_method_types": ["credit", "debit"],
            "feature_flags": { "allow_currency_selection": false, "allow_discount_code": false,
                               "allow_customer_editing_email": false,
                               "always_create_new_customer": request.customer.is_none() },
        });
        if let Some(days) = request.trial_days {
            body["subscription_data"] = json!({ "trial_period_days": days });
        }
        body["customer"] = if let Some(id) = request.customer {
            // Dodo's existing-customer request accepts an ID only and prefills that customer's email.
            let Ok(customer): Result<Customer> = self.send(self.request(Method::GET, &["customers", id])?).await else {
                return Ok(CheckoutCreation::Rejected);
            };
            if customer.customer_id != id
                || customer.email.as_deref().and_then(crate::invites::normalise_email).as_deref()
                    != Some(request.verified_email)
            {
                return Ok(CheckoutCreation::Rejected);
            }
            json!({ "customer_id": id })
        } else {
            json!({ "email": request.verified_email })
        };
        match self.send(self.request(Method::POST, &["checkouts"])?.json(&body)).await {
            Ok(checkout) => Ok(CheckoutCreation::Created(checkout)),
            // The create endpoint documents 422 as rejection of the request parameters.
            Err(error)
                if error.downcast_ref::<reqwest::Error>().and_then(reqwest::Error::status)
                    == Some(reqwest::StatusCode::UNPROCESSABLE_ENTITY) =>
            {
                Ok(CheckoutCreation::Rejected)
            }
            Err(error) => Err(error),
        }
    }

    async fn checkout(&self, id: &str) -> Result<CheckoutStatus> {
        self.send(self.request(Method::GET, &["checkouts", id])?).await
    }

    async fn find_subscriptions(
        &self,
        since: i64,
        product: &str,
        customer: Option<&str>,
        metadata: &Metadata,
        first_page: u64,
    ) -> Result<SubscriptionBatch> {
        const SCAN_PAGES: u64 = 4;
        let since = Timestamp::from_second(since).context("invalid checkout creation time")?.to_string();
        let mut filters = vec![("created_at_gte", since.as_str()), ("product_id", product)];
        if let Some(customer) = customer {
            filters.push(("customer_id", customer));
        }
        let mut subscriptions = Vec::new();
        let mut next_page = Some(first_page + SCAN_PAGES);
        for page in first_page..first_page + SCAN_PAGES {
            let items: Vec<SubscriptionRef> = self.page("subscriptions", &filters, page).await?;
            let has_more = items.len() >= PAGE_SIZE;
            subscriptions.extend(items.into_iter().filter(|item| &item.metadata == metadata));
            if !has_more {
                next_page = None;
                break;
            }
        }
        subscriptions.sort_unstable_by(|a, b| a.subscription_id.cmp(&b.subscription_id));
        subscriptions.dedup_by(|a, b| a.subscription_id == b.subscription_id);
        Ok(SubscriptionBatch { subscriptions, next_page })
    }

    async fn subscription(&self, id: &str) -> Result<Subscription> {
        self.send(self.request(Method::GET, &["subscriptions", id])?).await
    }

    async fn cancel_subscription(&self, id: &str) -> Result<()> {
        self.request(Method::PATCH, &["subscriptions", id])?
            .json(&serde_json::json!({"status": "cancelled"}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    async fn payments(&self, subscription: &str) -> Result<Vec<Payment>> {
        self.list("payments", &[("subscription_id", subscription)]).await
    }

    async fn find_checkout_payments(
        &self,
        since: i64,
        until: i64,
        customer: Option<&str>,
        metadata: &Metadata,
        first_page: u64,
    ) -> Result<CheckoutPaymentBatch> {
        // Four requests leave room for subscription verification within the worker timeout.
        const SCAN_PAGES: u64 = 4;
        let since = Timestamp::from_second(since).context("invalid checkout creation time")?.to_string();
        let until = Timestamp::from_second(until).context("invalid checkout expiry time")?.to_string();
        let mut filters = vec![("created_at_gte", since.as_str()), ("created_at_lte", until.as_str())];
        if let Some(customer) = customer {
            filters.push(("customer_id", customer));
        }
        let mut payments = Vec::new();
        for page in first_page..first_page + SCAN_PAGES {
            let items: Vec<CheckoutPayment> = self.page("payments", &filters, page).await?;
            let has_more = items.len() >= PAGE_SIZE;
            payments.extend(items.into_iter().filter(|item| &item.metadata == metadata));
            if !has_more {
                return Ok(CheckoutPaymentBatch { payments, next_page: None });
            }
        }
        Ok(CheckoutPaymentBatch { payments, next_page: Some(first_page + SCAN_PAGES) })
    }

    async fn payment(&self, id: &str) -> Result<Payment> {
        self.send(self.request(Method::GET, &["payments", id])?).await
    }

    async fn refund(&self, id: &str) -> Result<Refund> {
        self.send(self.request(Method::GET, &["refunds", id])?).await
    }

    async fn portal(&self, customer: &str, return_url: &Url) -> Result<String> {
        #[derive(Deserialize)]
        struct Session {
            link: String,
        }
        let session: Session = self
            .send(
                self.request(Method::POST, &["customers", customer, "customer-portal", "session"])?
                    .query(&[("send_email", "false"), ("return_url", return_url.as_str())]),
            )
            .await?;
        Ok(session.link)
    }
}
