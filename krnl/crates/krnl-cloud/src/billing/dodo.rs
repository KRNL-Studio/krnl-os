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
    pub trial_days: u32,
    pub customer: Option<&'a str>,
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
    pub currency: String,
    pub status: Option<String>,
    pub payment_method: Option<String>,
    pub service_periods: Vec<ServicePeriod>,
    #[serde(default)]
    pub metadata: Metadata,
}

impl Payment {
    pub fn belongs_to(&self, sub: &Subscription) -> bool {
        self.subscription_id.as_deref() == Some(&sub.reference.subscription_id)
            && self.customer.customer_id == sub.customer.customer_id
    }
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
    async fn create_checkout(&self, request: CheckoutRequest<'_>) -> Result<Checkout>;
    async fn checkout(&self, id: &str) -> Result<CheckoutStatus>;
    async fn find_subscriptions(&self, since: i64, product: &str, metadata: &Metadata) -> Result<Vec<SubscriptionRef>>;
    async fn subscription(&self, id: &str) -> Result<Subscription>;
    async fn payments(&self, subscription: &str) -> Result<Vec<Payment>>;
    async fn payment(&self, id: &str) -> Result<Payment>;
    async fn refund(&self, id: &str) -> Result<Refund>;
    async fn portal(&self, customer: &str, return_url: &Url) -> Result<String>;
}

pub(super) struct HttpDodo {
    client: Client,
    base: Url,
    key: Zeroizing<String>,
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

    async fn list<T: DeserializeOwned>(&self, path: &str, filters: &[(&str, &str)]) -> Result<Vec<T>> {
        #[derive(Deserialize)]
        struct Page<T> {
            items: Vec<T>,
        }
        const PAGE_SIZE: usize = 100;
        let mut items = Vec::new();
        for page in 0..20 {
            let response: Page<T> = self
                .send(
                    self.request(Method::GET, &[path])?
                        .query(filters)
                        .query(&[("page_size", PAGE_SIZE), ("page_number", page)]),
                )
                .await?;
            let has_more = response.items.len() >= PAGE_SIZE;
            items.extend(response.items);
            if !has_more {
                return Ok(items);
            }
        }
        anyhow::bail!("Dodo list exceeded the reconciliation page limit")
    }
}

#[async_trait]
impl Dodo for HttpDodo {
    async fn create_checkout(&self, request: CheckoutRequest<'_>) -> Result<Checkout> {
        let mut body = json!({
            "product_cart": [{ "product_id": request.product, "quantity": request.quantity }],
            "metadata": request.metadata,
            "return_url": request.return_url.as_str(),
            "subscription_data": { "trial_period_days": request.trial_days },
            "allowed_payment_method_types": ["credit", "debit"],
            "feature_flags": { "allow_currency_selection": false, "allow_discount_code": false,
                               "always_create_new_customer": request.customer.is_none() },
        });
        if let Some(id) = request.customer {
            body["customer"] = json!({ "customer_id": id });
        }
        self.send(self.request(Method::POST, &["checkouts"])?.json(&body)).await
    }

    async fn checkout(&self, id: &str) -> Result<CheckoutStatus> {
        self.send(self.request(Method::GET, &["checkouts", id])?).await
    }

    async fn find_subscriptions(&self, since: i64, product: &str, metadata: &Metadata) -> Result<Vec<SubscriptionRef>> {
        let since = Timestamp::from_second(since).context("invalid checkout creation time")?.to_string();
        let mut items: Vec<SubscriptionRef> =
            self.list("subscriptions", &[("created_at_gte", &since), ("product_id", product)]).await?;
        items.retain(|item| &item.metadata == metadata);
        Ok(items)
    }

    async fn subscription(&self, id: &str) -> Result<Subscription> {
        self.send(self.request(Method::GET, &["subscriptions", id])?).await
    }

    async fn payments(&self, subscription: &str) -> Result<Vec<Payment>> {
        self.list("payments", &[("subscription_id", subscription)]).await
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
