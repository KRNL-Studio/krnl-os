use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use jiff::Timestamp;
use krnl_store::rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Notify};
use tokio::time::{timeout, Duration};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

use super::queue;
use super::trial::Trials;
use super::DAY;
use crate::tests::gateway_tests::{echo_upload, open_stream, Server};
use crate::tests::{provider_url, FORM_POLICY};
use crate::{dashboard_router, now, Config, Dashboard, SESSION_COOKIE};

pub(crate) mod comp;
pub(crate) mod lifecycle;
mod reservations;
mod seat;
mod trial;
mod waiting;

const HOST: &str = "app.krnlcloud.test";
const ORIGIN: &str = "https://app.krnlcloud.test";
const KEY: &str = "synthetic-local-dodo-api-key";
const SIGNING_KEY: &[u8] = &[23; 32];

#[derive(Default)]
struct FakeState {
    requests: usize,
    checkouts: Vec<Value>,
    sessions: HashMap<String, Value>,
    subscriptions: HashMap<String, Value>,
    payments: HashMap<String, Value>,
    refunds: HashMap<String, Value>,
    portals: Vec<String>,
    customers: HashMap<String, String>,
    reject_checkout: bool,
    unlisted_payments: Vec<String>,
    lose_checkout_response: bool,
    unavailable: bool,
    lookup_timeout: bool,
    pause_payments: Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>,
}

async fn dodo(State(state): State<Arc<Mutex<FakeState>>>, req: Request) -> Response {
    state.lock().unwrap().requests += 1;
    assert_eq!(req.headers()[header::AUTHORIZATION], format!("Bearer {KEY}"));
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    let segments = path.trim_start_matches('/').split('/').collect::<Vec<_>>();
    let query: HashMap<_, _> = url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()).collect();
    let body = to_bytes(body, 16 * 1024).await.unwrap();
    if parts.method == Method::GET && segments == ["payments"] {
        let pause = state.lock().unwrap().pause_payments.take();
        if let Some((reached, resume)) = pause {
            reached.send(()).unwrap();
            resume.await.unwrap();
        }
    }
    let mut state = state.lock().unwrap();
    if state.lookup_timeout {
        return StatusCode::GATEWAY_TIMEOUT.into_response();
    }
    if state.unavailable {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let answer = match (parts.method, segments.as_slice()) {
        (Method::POST, ["checkouts"]) => {
            if std::mem::take(&mut state.reject_checkout) {
                return StatusCode::UNPROCESSABLE_ENTITY.into_response();
            }
            let request: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request["product_cart"].as_array().unwrap().len(), 1);
            let workspace = request["metadata"]["workspace_id"].as_str().unwrap();
            assert_eq!(request["return_url"], format!("{ORIGIN}/workspaces/{workspace}/status"));
            assert_eq!(request["allowed_payment_method_types"], json!(["credit", "debit"]));
            assert_eq!(request["metadata"].as_object().unwrap().len(), 2);
            let session = format!("cks_{}", state.checkouts.len() + 1);
            let checkout_url = format!("https://test.checkout.dodopayments.com/session/{session}");
            state.checkouts.push(request);
            state.sessions.insert(
                session.clone(),
                json!({
                    "id": session, "created_at": stamp(now()), "customer_email": null,
                    "payment_id": null, "payment_status": null
                }),
            );
            if std::mem::take(&mut state.lose_checkout_response) {
                return Response::new(Body::from_stream(futures_util::stream::once(async {
                    Err::<String, _>(std::io::Error::other("synthetic interrupted checkout response"))
                })));
            }
            Some(json!({ "session_id": session, "checkout_url": checkout_url }))
        }
        (Method::GET, ["checkouts", id]) => state.sessions.get(*id).cloned(),
        (Method::GET, ["subscriptions", id]) => state.subscriptions.get(*id).cloned(),
        (Method::PATCH, ["subscriptions", id]) => {
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({"status": "cancelled"}));
            state.subscriptions.get_mut(*id).unwrap()["status"] = json!("cancelled");
            return StatusCode::NO_CONTENT.into_response();
        }
        (Method::GET, ["payments", id]) => state.payments.get(*id).cloned(),
        (Method::GET, ["refunds", id]) => state.refunds.get(*id).cloned(),
        (Method::GET, ["subscriptions"]) => {
            let page_size = query["page_size"].parse::<usize>().unwrap();
            let page_number = query["page_number"].parse::<usize>().unwrap();
            let after = query["created_at_gte"].parse::<Timestamp>().unwrap();
            let created = |item: &Value| item["created_at"].as_str().unwrap().parse::<Timestamp>().unwrap();
            let mut items: Vec<_> = state
                .subscriptions
                .values()
                .filter(|item| {
                    item["product_id"] == query["product_id"].as_ref()
                        && query.get("customer_id").is_none_or(|id| item["customer"]["customer_id"] == id.as_ref())
                        && created(item) >= after
                })
                .collect();
            items.sort_unstable_by(|a, b| {
                created(b)
                    .cmp(&created(a))
                    .then_with(|| a["subscription_id"].as_str().cmp(&b["subscription_id"].as_str()))
            });
            Some(
                json!({ "items": items.into_iter().skip(page_number * page_size).take(page_size).collect::<Vec<_>>() }),
            )
        }
        (Method::GET, ["payments"]) => {
            let page_size = query["page_size"].parse::<usize>().unwrap();
            let page_number = query["page_number"].parse::<usize>().unwrap();
            let created = |item: &Value| item["created_at"].as_str().map(|at| at.parse::<Timestamp>().unwrap());
            let start = query.get("created_at_gte").map(|date| date.parse::<Timestamp>().unwrap());
            let end = query.get("created_at_lte").map(|date| date.parse::<Timestamp>().unwrap());
            let mut items: Vec<_> = state
                .payments
                .values()
                .filter(|item| {
                    query.get("subscription_id").is_none_or(|id| item["subscription_id"] == id.as_ref())
                        && query.get("customer_id").is_none_or(|id| item["customer"]["customer_id"] == id.as_ref())
                        && created(item)
                            .is_none_or(|at| start.is_none_or(|start| at >= start) && end.is_none_or(|end| at <= end))
                        && !state.unlisted_payments.iter().any(|id| item["payment_id"] == *id)
                })
                .collect();
            items.sort_unstable_by(|a, b| {
                created(b).cmp(&created(a)).then_with(|| a["payment_id"].as_str().cmp(&b["payment_id"].as_str()))
            });
            Some(
                json!({ "items": items.into_iter().skip(page_number * page_size).take(page_size).collect::<Vec<_>>() }),
            )
        }
        (Method::GET, ["customers", id]) => state.customers.get(*id).map(|email| {
            json!({
                "customer_id": id, "email": email
            })
        }),
        (Method::POST, ["customers", id, "customer-portal", "session"]) => {
            assert_eq!(query["send_email"], "false");
            assert_eq!(query["return_url"], format!("{ORIGIN}/"));
            state.portals.push((*id).into());
            Some(json!({"link": "https://test.customer.dodopayments.com/session/synthetic"}))
        }
        _ => None,
    };
    answer.map_or_else(|| StatusCode::NOT_FOUND.into_response(), |answer| Json(answer).into_response())
}

fn stamp(at: i64) -> String {
    Timestamp::from_second(at).unwrap().to_string()
}

struct Fixture {
    dir: tempfile::TempDir,
    provider: String,
    _server: tokio::task::JoinHandle<()>,
    app: Router,
    state: Arc<Dashboard>,
    fake: Arc<Mutex<FakeState>>,
    since: i64,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self._server.abort();
    }
}

impl Fixture {
    async fn new() -> Self {
        Self::with_worker(None).await
    }

    async fn with_worker(provisioning: Option<Arc<crate::provisioning::Worker>>) -> Self {
        Self::configured(provisioning, crate::db::Admission::Invite).await
    }

    async fn configured(
        provisioning: Option<Arc<crate::provisioning::Worker>>,
        admission: crate::db::Admission,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Mutex::new(FakeState::default()));
        let router = Router::new().fallback(dodo).with_state(fake.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let state = Self::dashboard(dir.path(), &base, provisioning, admission, Trials::default());
        let app = dashboard_router(state.clone());
        Self { dir, provider: base, _server: server, app, state, fake, since: now() }
    }

    fn dashboard(
        dir: &std::path::Path,
        provider: &str,
        provisioning: Option<Arc<crate::provisioning::Worker>>,
        admission: crate::db::Admission,
        trials: Trials,
    ) -> Arc<Dashboard> {
        let config = [
            ("KRNL_CLOUD_DB_PATH", dir.join("billing.db").to_str().unwrap().into()),
            ("KRNL_CLOUD_INIT", "1".into()),
            ("KRNL_CLOUD_DB_KEY_HEX", "12".repeat(32)),
            ("KRNL_CLOUD_COOKIE_KEY_HEX", "34".repeat(32)),
            ("KRNL_CLOUD_BASE_DOMAIN", "krnlcloud.test".into()),
            ("KRNL_CLOUD_CALLBACK_URL", format!("{ORIGIN}/auth/callback")),
            ("KRNL_CLOUD_LOGOUT_RETURN_URL", format!("{ORIGIN}/")),
            ("KRNL_CLOUD_WORKOS_CLIENT_ID", "client_fixture".into()),
            ("KRNL_CLOUD_WORKOS_ISSUER", "https://api.workos.com/user_management/client_fixture".into()),
            ("KRNL_WORKOS_API_KEY", "synthetic-workos-key".into()),
            ("KRNL_CLOUD_DODO_MODE", "test".into()),
            ("KRNL_CLOUD_DODO_TEST_BASE_URL", provider.into()),
            ("KRNL_CLOUD_DODO_TEST_API_KEY", KEY.into()),
            ("KRNL_CLOUD_DODO_TEST_WEBHOOK_SECRET", format!("whsec_{}", STANDARD.encode(SIGNING_KEY))),
            ("KRNL_CLOUD_DODO_TEST_SOLO_PRODUCT_ID", "pdt_solo".into()),
            ("KRNL_CLOUD_DODO_TEST_TEAM_PRODUCT_ID", "pdt_team".into()),
            ("KRNL_CLOUD_TRIAL", if trials.open { "open" } else { "card" }.into()),
            ("KRNL_CLOUD_TRIAL_MAX_OPEN", trials.max_open.to_string()),
            ("KRNL_CLOUD_TRIAL_MAX_PER_DAY", trials.max_per_day.to_string()),
            ("KRNL_CLOUD_TRIAL_SLEEP", if trials.sleep { "on" } else { "off" }.into()),
            ("KRNL_CLOUD_SOLO_SLEEP", if trials.solo_sleep { "on" } else { "off" }.into()),
            ("KRNL_CLOUD_SEAT_SPACE", if trials.seats { "on" } else { "off" }.into()),
        ];
        let mut config =
            Config::read(|key| config.iter().find(|(name, _)| key == *name).map(|(_, value)| value.clone())).unwrap();
        assert!(config.email_sender.is_none());
        config.provisioning = provisioning;
        config.admission = admission;
        assert_eq!(config.trials, trials);
        Arc::new(Dashboard::new(config).unwrap())
    }

    /// Deploy again on the same database with other trial settings.
    fn redeploy(&mut self, trials: Trials) {
        let (provisioning, admission) = (self.state.provisioning.clone(), self.state.admission);
        self.state = Self::dashboard(self.dir.path(), &self.provider, provisioning, admission, trials);
        self.app = dashboard_router(self.state.clone());
    }

    fn conn<T>(&self, f: impl FnOnce(&Connection) -> T) -> T {
        self.state.db.with_connection(|conn| Ok(f(conn))).unwrap()
    }

    fn owner(&self, owner: &str) -> (String, String) {
        self.owner_with_email(owner, Some(&format!("{owner}@example.test")))
    }

    fn owner_with_email(&self, owner: &str, email: Option<&str>) -> (String, String) {
        let token = crate::random_token();
        let digest = crate::keyed_hash(&self.state.session_key, token.as_bytes());
        self.conn(|db| {
            db.execute(
                "INSERT INTO accounts (id, workos_subject, created_at, verified_email) VALUES (?1, ?1, ?2, ?3)",
                params![owner, self.since, email],
            ).unwrap();
            db.execute(
                "INSERT INTO dashboard_sessions (digest, account_id, refresh_ciphertext, expires_at, workos_sid, access_until, verified_email)
                 VALUES (?1, ?2, x'00', ?3, 'session_fixture', ?3, ?4)",
                params![digest, owner, self.since + DAY, email],
            ).unwrap();
        });
        (format!("{SESSION_COOKIE}={token}"), self.state.csrf_token(&digest))
    }

    fn reserve(&self, owner: &str, plan: &str, quantity: u32) -> String {
        let id = Uuid::new_v4().to_string();
        self.reserve_with_id(owner, plan, quantity, &id, &format!("fixture-{}", &id[..8]));
        id
    }

    fn reserve_with_id(&self, owner: &str, plan: &str, quantity: u32, id: &str, slug: &str) {
        self.conn(|db| {
            db.execute(
                "INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state, access_state,
                                         observed_state, generation, created_at)
                 VALUES (?1, ?2, 'Fixture', ?3, ?4, 'sin', 'unbilled', 'pending_checkout', 'unprovisioned', 1, ?5)",
                params![id, owner, plan, quantity, self.since],
            )
            .unwrap();
            db.execute(
                "INSERT INTO slug_reservations (slug, workspace_id, expires_at) VALUES (?1, ?2, ?3)",
                params![slug, id, self.since + 3600],
            )
            .unwrap();
        });
    }

    async fn post(&self, owner: &(String, String), path: &str, origin: &str, fields: &[(&str, &str)]) -> Response {
        let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(fields).finish();
        self.app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(path)
                    .header(header::HOST, HOST)
                    .header(header::COOKIE, &owner.0)
                    .header(header::ORIGIN, origin)
                    .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
    }

    async fn checkout(&self, owner: &(String, String), id: &str, quantity: &str, days: &str) -> StatusCode {
        self.checkout_versions(owner, id, quantity, days, crate::ui::checkout_versions()).await
    }

    async fn checkout_versions(
        &self,
        owner: &(String, String),
        id: &str,
        quantity: &str,
        days: &str,
        versions: (u32, u32),
    ) -> StatusCode {
        self.post(
            owner,
            &format!("/workspaces/{id}/checkout"),
            ORIGIN,
            &[
                ("csrf_token", &owner.1),
                ("quantity", quantity),
                ("trial_days", days),
                ("terms_version", &versions.0.to_string()),
                ("privacy_version", &versions.1.to_string()),
            ],
        )
        .await
        .status()
    }

    fn activate(&self, index: usize, subscription: &str, customer: &str, created: i64) -> i64 {
        let mut state = self.fake.lock().unwrap();
        let request = state.checkouts[index].clone();
        let session = format!("cks_{}", index + 1);
        let cart = &request["product_cart"][0];
        let seats = cart["quantity"].as_i64().unwrap();
        let price = if cart["product_id"] == "pdt_solo" { 1900 } else { 2500 * seats };
        let email = state
            .customers
            .get(customer)
            .cloned()
            .unwrap_or_else(|| request["customer"]["email"].as_str().unwrap_or("unbound@example.test").to_owned());
        let mailbox = |email: &str| {
            let (local, domain) = email.split_once('@').unwrap();
            format!("{}@{}", local.split('+').next().unwrap(), domain).to_ascii_lowercase()
        };
        let used_trial = state.subscriptions.values().any(|sub| {
            sub["product_id"] == cart["product_id"]
                && sub["trial_period_days"] == 14
                && mailbox(sub["customer"]["email"].as_str().unwrap()) == mailbox(&email)
        });
        let trial =
            request["subscription_data"]["trial_period_days"].as_i64().unwrap_or(if used_trial { 0 } else { 14 });
        let date = created + if trial == 0 { 30 * DAY } else { trial * DAY };
        state.customers.insert(customer.into(), email.clone());
        let payment = format!("pay_initial_{index}");
        let periods = if trial == 0 {
            json!([{ "subscription_id": subscription, "starts_at": stamp(created),
                     "ends_at": stamp(created + 30 * DAY), "proration_factor": "1" }])
        } else {
            json!([])
        };
        state.sessions.get_mut(&session).unwrap()["payment_id"] = json!(payment);
        state.sessions.get_mut(&session).unwrap()["payment_status"] = json!("succeeded");
        state.subscriptions.insert(
            subscription.into(),
            json!({
                "subscription_id": subscription, "status": "active", "metadata": request["metadata"],
                "customer": { "customer_id": customer, "email": email }, "product_id": cart["product_id"], "quantity": seats,
                "currency": "USD", "recurring_pre_tax_amount": price, "payment_frequency_count": 1,
                "payment_frequency_interval": "Month", "created_at": stamp(created), "next_billing_date": stamp(date),
                "trial_period_days": trial, "payment_method_id": "pm_card", "cancel_at_next_billing_date": false
            }),
        );
        state.payments.insert(
            payment.clone(),
            json!({
                "payment_id": payment, "customer": { "customer_id": customer, "email": email }, "status": "succeeded",
                "subscription_id": subscription, "checkout_session_id": session, "payment_method": "card",
                "total_amount": if trial == 0 { price } else { 0 }, "currency": "USD", "created_at": stamp(created),
                "service_periods": periods, "metadata": request["metadata"], "invoice_id": null
            }),
        );
        date
    }

    fn renewal(&self, sub: &str, id: &str, start: i64, status: &str) -> i64 {
        let mut state = self.fake.lock().unwrap();
        let subscription = state.subscriptions.get_mut(sub).unwrap();
        let end = start + 30 * DAY;
        if status == "succeeded" {
            subscription["next_billing_date"] = json!(stamp(end));
        }
        let customer = subscription["customer"].clone();
        let price = subscription["recurring_pre_tax_amount"].clone();
        state.payments.insert(
            id.into(),
            json!({
                "payment_id": id, "customer": customer, "status": status, "subscription_id": sub,
                "currency": "USD", "total_amount": price, "invoice_id": "inv_renewal",
                "created_at": stamp(start), "charge_type": "renewal",
                "service_periods": if status == "succeeded" {
                    json!([{ "subscription_id": sub, "starts_at": stamp(start),
                             "ends_at": stamp(end), "proration_factor": "1.00" }])
                } else {
                    json!([])
                }
            }),
        );
        end
    }

    async fn refund(&self, id: &str, payment: &str, amount: i64, at: i64) {
        self.fake.lock().unwrap().refunds.insert(
            id.into(),
            json!({
                "refund_id": id, "payment_id": payment, "customer": { "customer_id": "cus_alice" },
                "status": "succeeded", "amount": amount, "currency": "USD"
            }),
        );
        assert_eq!(
            self.event(id, "refund.succeeded", at, json!({"refund_id": id, "payment_id": payment})).await,
            StatusCode::NO_CONTENT
        );
    }

    async fn event(&self, delivery: &str, kind: &str, at: i64, data: Value) -> StatusCode {
        let body = serde_json::to_string(&json!({
            "business_id": "biz_fixture", "type": kind, "timestamp": stamp(at), "data": data,
        }))
        .unwrap();
        self.webhook(delivery, now(), &body, false).await
    }

    async fn webhook(&self, id: &str, stamp: i64, body: &str, tampered: bool) -> StatusCode {
        let payload = format!("{id}.{stamp}.{body}");
        let mac = ring::hmac::sign(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, SIGNING_KEY), payload.as_bytes());
        let signature = format!("v7,ignored v1,{}", STANDARD.encode(mac.as_ref()));
        let body = if tampered { format!("{body} ") } else { body.to_owned() };
        self.app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/webhooks/dodo")
                    .header(header::HOST, HOST)
                    .header("webhook-id", id)
                    .header("webhook-timestamp", stamp)
                    .header("webhook-signature", signature)
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
    }

    async fn drain(&self, at: i64) {
        let billing = self.state.billing.as_deref().unwrap();
        for _ in 0..40 {
            if !queue::tick(&self.state.db, billing, None, &self.state.gateway, move || at).await.unwrap() {
                return;
            }
        }
        panic!("billing jobs did not drain");
    }

    fn workspace(&self, id: &str) -> (String, String, String, Option<i64>, Option<i64>) {
        self.conn(|db| {
            db.query_row(
                "SELECT billing_state, access_state, observed_state, billing_access_until, retention_deadline
               FROM workspaces WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap()
        })
    }

    fn count(&self, sql: &str) -> i64 {
        self.conn(|db| db.query_row(sql, [], |r| r.get(0)).unwrap())
    }

    fn last_delivery(&self) -> i64 {
        self.count("SELECT max(received_at) FROM webhook_inbox")
    }

    async fn start_trial(&self) -> (String, (String, String), i64) {
        let owner = self.owner("owner_alice");
        let id = self.reserve("owner_alice", "solo", 1);
        assert_eq!(self.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
        let first_charge = self.activate(0, "sub_first", "cus_alice", self.since);
        assert_eq!(
            self.event("msg_active", "subscription.active", self.since, json!({"subscription_id": "sub_first"})).await,
            StatusCode::NO_CONTENT
        );
        self.drain(self.last_delivery()).await;
        assert_eq!(
            self.workspace(&id),
            ("trialing".into(), "active".into(), "unprovisioned".into(), Some(first_charge), None)
        );
        (id, owner, first_charge)
    }
}

#[tokio::test]
async fn day_fourteen_settlement_and_reordered_deliveries_provision_once() {
    let fixture = Fixture::new().await;
    let (id, _, trial_end) = fixture.start_trial().await;
    assert_eq!(fixture.count("SELECT count(*) FROM billing_payments WHERE period_end IS NOT NULL"), 0);
    let paid_through = fixture.renewal("sub_first", "pay_day14", trial_end, "succeeded");
    let renewal = json!({"subscription_id": "sub_first"});
    for (msg, kind, at) in [
        ("msg_renewed", "subscription.renewed", trial_end),
        ("msg_renewed", "subscription.renewed", trial_end),
        ("msg_late_active", "subscription.active", fixture.since),
    ] {
        assert_eq!(fixture.event(msg, kind, at, renewal.clone()).await, StatusCode::NO_CONTENT);
    }
    assert_eq!(
        fixture
            .event(
                "msg_paid",
                "payment.succeeded",
                trial_end,
                json!({"payment_id": "pay_day14", "subscription_id": "sub_first"})
            )
            .await,
        StatusCode::NO_CONTENT
    );
    fixture.drain(trial_end).await;
    assert_eq!(
        fixture.workspace(&id),
        ("paid".into(), "active".into(), "unprovisioned".into(), Some(paid_through), None)
    );
    assert_eq!(
        fixture.count(
            "SELECT count(*) FROM billing_payments WHERE payment_id = 'pay_day14' AND invoice_id = 'inv_renewal'"
        ),
        1
    );
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox"), 4);

    // The assigned slug also prevents another job after the worker completes or closes the first one.
    fixture.conn(|conn| conn.execute("DELETE FROM jobs WHERE action = 'provision'", []).unwrap());
    assert_eq!(
        fixture.event("msg_verified_again", "subscription.active", trial_end, renewal).await,
        StatusCode::NO_CONTENT
    );
    fixture.drain(trial_end).await;
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 0);
}

#[tokio::test]
async fn trial_reminder_queues_once_without_resend_configuration() {
    let fixture = Fixture::new().await;
    let (workspace, _, due) = fixture.start_trial().await;
    let remind_at = due - 3 * DAY;
    fixture.drain(remind_at - 1).await;
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox"), 0);
    assert_eq!(fixture.count("SELECT run_after FROM jobs WHERE action = 'subscription'"), remind_at);
    fixture.drain(remind_at).await;

    for _ in 0..2 {
        assert_eq!(
            fixture
                .event("repeat_trial", "subscription.active", remind_at, json!({"subscription_id": "sub_first"}))
                .await,
            StatusCode::NO_CONTENT
        );
    }
    fixture.drain(remind_at + 1).await;
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'trial' AND state = 'pending' AND attempts = 0 AND first_attempt_at IS NULL"), 1);

    let message = crate::email::tests::send_one(&fixture.state.db, remind_at + 1).await;
    assert!(message["text"].as_str().unwrap().contains("US$19.00 before tax"));
    assert!(message["text"].as_str().unwrap().contains(&format!("{ORIGIN}/workspaces/{workspace}/billing-portal")));
}

#[tokio::test]
async fn failed_collection_expires_grace_and_sets_retention() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    let grace_end = due + 7 * DAY;
    let failure = json!({
        "payment_id": "pay_failed",
        "customer": {"customer_id": "cus_alice", "email": "webhook-address@example.test"}
    });
    fixture.conn(|conn| {
        conn.execute("UPDATE accounts SET verified_email = 'new-owner@example.test' WHERE id = 'owner_alice'", [])
            .unwrap();
    });
    for _ in 0..2 {
        assert_eq!(fixture.event("msg_failed", "payment.failed", due, failure.clone()).await, StatusCode::NO_CONTENT);
    }
    fixture.drain(due).await;
    assert_eq!(
        fixture.workspace(&id),
        ("past_due".into(), "active".into(), "unprovisioned".into(), Some(grace_end), None)
    );

    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("past_due");
    assert_eq!(
        fixture
            .event(
                "msg_past_due",
                "subscription.past_due",
                due,
                json!({"subscription_id": "sub_first", "past_due_ends_at": stamp(due + 15 * DAY)})
            )
            .await,
        StatusCode::NO_CONTENT
    );
    fixture.drain(grace_end - 1).await;
    assert_eq!(fixture.workspace(&id).1, "active");
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_failed'"), 1);
    assert_eq!(fixture.count("SELECT expires_at FROM email_outbox WHERE kind = 'payment_failed'"), grace_end);
    let notice = crate::email::tests::send_one(&fixture.state.db, grace_end - 1).await;
    assert_eq!(notice["to"], json!(["new-owner@example.test"]));
    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("on_hold");
    fixture.drain(grace_end + DAY).await;
    assert_eq!(
        fixture.workspace(&id),
        ("on_hold".into(), "suspended".into(), "unprovisioned".into(), None, Some(grace_end + 30 * DAY))
    );
    fixture.drain(grace_end + 2 * DAY).await;
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended'"), 1);
    assert_eq!(fixture.count("SELECT expires_at FROM email_outbox WHERE kind = 'suspended'"), grace_end + 30 * DAY);
}

#[tokio::test]
async fn reconciliation_supersedes_a_payment_failure_on_settlement() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    fixture.drain(due).await;
    assert_eq!(
        fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_failed' AND state = 'pending'"),
        1
    );

    fixture.renewal("sub_first", "pay_recovered", due, "succeeded");
    fixture.event("msg_recovered", "payment.succeeded", due + 60, json!({"payment_id": "pay_recovered"})).await;
    fixture.drain(due + 60).await;
    assert_eq!(fixture.workspace(&id).0, "paid");
    assert_eq!(
        fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_failed' AND state = 'superseded'"),
        1
    );
    crate::email::tests::assert_no_delivery(&fixture.state.db, due + 60).await;
}

#[tokio::test]
async fn worker_supersedes_a_payment_failure_for_an_earlier_cycle() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    fixture.drain(due).await;
    fixture.conn(|conn| {
        conn.execute("UPDATE subscriptions SET grace_due = grace_due + 1 WHERE current = 1", []).unwrap();
    });

    assert_eq!(fixture.workspace(&id).0, "past_due");
    crate::email::tests::assert_no_delivery(&fixture.state.db, due).await;
    assert_eq!(
        fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_failed' AND state = 'superseded'"),
        1
    );
}

#[tokio::test]
async fn cancellation_honours_the_paid_period_and_recovery_has_no_trial() {
    let fixture = Fixture::new().await;
    let (id, owner, due) = fixture.start_trial().await;
    let until = fixture.renewal("sub_first", "pay_renewal", due, "succeeded");
    fixture.drain(due).await;
    let cancelled = due + 2 * DAY;
    {
        let mut fake = fixture.fake.lock().unwrap();
        let sub = fake.subscriptions.get_mut("sub_first").unwrap();
        sub["status"] = json!("cancelled");
        sub["cancelled_at"] = json!(stamp(cancelled));
        sub["cancel_at_next_billing_date"] = json!(false);
    }
    fixture.event("msg_cancelled", "subscription.cancelled", cancelled, json!({"subscription_id":"sub_first"})).await;
    fixture.drain(cancelled).await;
    assert_eq!(fixture.workspace(&id).0, "cancelled");
    assert_eq!(fixture.workspace(&id).3, Some(until));
    // A pre-opening hold leaves the paid period alone. A billing
    // replay must not lift the hold or send this core through resume.
    fixture.conn(|db| db.execute(
        "INSERT INTO bring_ins(workspace_id,buyer,pinned_sha256,source_sha256,seed,object,target_slug,released,operator_held)
         SELECT id,owner_id,?2,?2,?3,'backup',slug,1,1 FROM workspaces WHERE id=?1",
        params![id, "a".repeat(64), Uuid::new_v4().to_string()]).unwrap());
    fixture.event("msg_replay", "subscription.cancelled", cancelled, json!({"subscription_id":"sub_first"})).await;
    fixture.drain(cancelled).await;
    assert_eq!(fixture.workspace(&id).1, "active");
    assert_eq!(fixture.count("SELECT count(*) FROM bring_ins WHERE operator_held"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE action IN ('suspend','resume')"), 0);
    assert_eq!(fixture.checkout(&owner, &id, "1", "0").await, StatusCode::CONFLICT);
    fixture.drain(until - 1).await;
    assert_eq!(fixture.workspace(&id).1, "active");
    fixture.drain(until).await;
    assert_eq!(fixture.workspace(&id).1, "suspended");
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended' AND state = 'pending'"), 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "0").await, StatusCode::OK);
    {
        let fake = fixture.fake.lock().unwrap();
        assert_eq!(fake.checkouts[1]["customer"]["customer_id"], "cus_alice");
        assert_eq!(fake.checkouts[1]["feature_flags"]["allow_customer_editing_email"], false);
    }
    fixture.activate(1, "sub_recovery", "cus_alice", until);
    assert_eq!(
        fixture.event("msg_recovered", "subscription.active", until, json!({"subscription_id": "sub_recovery"})).await,
        StatusCode::NO_CONTENT,
    );
    fixture.drain(until).await;
    assert_eq!(fixture.workspace(&id).3, Some(until + 30 * DAY));
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended' AND state = 'superseded'"), 1);
    assert_eq!(
        fixture
            .event("msg_old_cancellation", "subscription.cancelled", due, json!({"subscription_id": "sub_first"}))
            .await,
        StatusCode::NO_CONTENT,
    );
    fixture.drain(until).await;
    assert_eq!(fixture.workspace(&id).3, Some(until + 30 * DAY));
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox WHERE result = 'superseded'"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 1);
}

#[tokio::test]
async fn full_refund_and_immediate_cancellation_end_access_at_provider_time() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    let paid_through = fixture.renewal("sub_first", "pay_renewal", due, "succeeded");
    fixture.drain(due).await;
    fixture.refund("ref_partial", "pay_renewal", 900, due + DAY).await;
    fixture.drain(due + DAY).await;
    assert_eq!(fixture.workspace(&id).3, Some(paid_through));

    let cancelled = due + 2 * DAY;
    {
        let mut fake = fixture.fake.lock().unwrap();
        let sub = fake.subscriptions.get_mut("sub_first").unwrap();
        sub["status"] = json!("cancelled");
        sub["cancelled_at"] = json!(stamp(cancelled));
    }
    fixture.refund("ref_balance", "pay_renewal", 1000, cancelled).await;
    fixture
        .event(
            "refund_replayed",
            "refund.succeeded",
            cancelled,
            json!({"refund_id": "ref_balance", "payment_id": "pay_renewal"}),
        )
        .await;
    fixture.drain(cancelled + DAY).await;
    assert_eq!(fixture.count("SELECT count(*) FROM billing_refunds"), 2);
    assert_eq!(
        fixture.workspace(&id),
        ("cancelled".into(), "suspended".into(), "unprovisioned".into(), Some(cancelled), Some(cancelled + 30 * DAY))
    );
}

#[tokio::test]
async fn refund_before_a_metadata_free_renewal_is_retried() {
    let fixture = Fixture::new().await;
    let (_, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_renewal", due, "succeeded");
    {
        let mut fake = fixture.fake.lock().unwrap();
        fake.unlisted_payments.push("pay_renewal".into());
        fake.payments.get_mut("pay_renewal").unwrap()["status"] = json!("processing");
    }
    fixture.refund("ref_early", "pay_renewal", 100, due).await;
    fixture.drain(due).await;
    assert_eq!(
        fixture.count("SELECT count(*) FROM webhook_inbox WHERE delivery_id = 'ref_early' AND result = 'pending'"),
        1
    );
    fixture.fake.lock().unwrap().payments.get_mut("pay_renewal").unwrap()["status"] = json!("succeeded");
    fixture.drain(due + 15).await;
    assert_eq!(fixture.count("SELECT count(*) FROM billing_refunds WHERE refund_id = 'ref_early'"), 1);
    assert_eq!(
        fixture.count("SELECT count(*) FROM webhook_inbox WHERE delivery_id = 'ref_early' AND result = 'reconciled'"),
        1
    );
}

#[tokio::test]
async fn signatures_replays_and_inbox_job_atomicity() {
    let fixture = Fixture::new().await;
    let body = format!(r#"{{"type":"subscription.updated","timestamp":"{}","data":{{}}}}"#, stamp(fixture.since));
    let at = now();
    for (id, time, tampered) in [("old", at - 301, false), ("future", at + 305, false), ("bad", at, true)] {
        assert_eq!(fixture.webhook(id, time, &body, tampered).await, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox"), 0);
    fixture.conn(|db| {
        db.execute_batch(
            "CREATE TRIGGER fail_inbox_job BEFORE INSERT ON jobs BEGIN SELECT raise(ABORT, 'fixture failure'); END;",
        )
        .unwrap()
    });
    assert!(fixture.webhook("msg_replay", at, &body, false).await.is_server_error());
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox"), 0);
    fixture.conn(|db| db.execute_batch("DROP TRIGGER fail_inbox_job").unwrap());
    for _ in 0..2 {
        assert_eq!(fixture.webhook("msg_replay", at, &body, false).await, StatusCode::NO_CONTENT);
    }
    assert_eq!(fixture.count("SELECT count(*) FROM jobs"), 1);
    fixture.drain(at + 1).await;
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox WHERE result = 'quarantined'"), 1);
    assert_eq!(fixture.webhook("msg_replay", at, &body, false).await, StatusCode::NO_CONTENT);
    assert_eq!(fixture.count("SELECT count(*) FROM jobs"), 0);

    assert_eq!(
        fixture
            .event("unknown_subscription", "subscription.active", at, json!({"subscription_id": "sub_unknown"}))
            .await,
        StatusCode::NO_CONTENT,
    );
    let first = fixture.last_delivery();
    for delay in [0, 15, 45, 105] {
        fixture.drain(first + delay).await;
    }
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox WHERE result = 'quarantined'"), 2);
    assert_eq!(fixture.count("SELECT count(*) FROM jobs"), 0);
}

#[tokio::test]
async fn interrupted_checkout_reconciles_before_any_new_session() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    fixture.fake.lock().unwrap().lose_checkout_response = true;
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(fixture.count("SELECT count(*) FROM checkout_attempts WHERE state = 'open' AND session_id IS NULL"), 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::CONFLICT);
    fixture.drain(fixture.since + 90).await;
    assert_eq!(fixture.fake.lock().unwrap().checkouts.len(), 1);
    let first_charge = fixture.activate(0, "sub_recovered", "cus_alice", fixture.since + 91);
    fixture.drain(fixture.since + 121).await;
    assert_eq!(fixture.workspace(&id).3, Some(first_charge));
    assert_eq!(
        fixture.count("SELECT count(*) FROM checkout_attempts WHERE session_id = 'cks_1' AND state = 'bound'"),
        1
    );
    assert_eq!(fixture.fake.lock().unwrap().checkouts.len(), 1);
}

#[tokio::test]
async fn checkout_accepts_only_the_displayed_versions_and_preserves_each_acceptance() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let solo = fixture.reserve("owner_alice", "solo", 1);
    let (terms, privacy) = crate::ui::checkout_versions();
    for stale in [(terms - 1, privacy), (terms, privacy - 1)] {
        assert_eq!(fixture.checkout_versions(&owner, &solo, "1", "14", stale).await, StatusCode::CONFLICT);
    }
    assert_eq!(fixture.count("SELECT count(*) FROM checkout_acceptances"), 0);
    assert_eq!(fixture.checkout(&owner, &solo, "1", "14").await, StatusCode::OK);
    let recorded = fixture.conn(|db| {
        db.query_row(
            "SELECT count(*) FROM checkout_acceptances v JOIN checkout_attempts a ON v.attempt_id = a.id
             WHERE a.workspace_id = ?1 AND a.owner_id = 'owner_alice' AND v.terms_version = ?2
               AND v.privacy_version = ?3 AND v.accepted_at = a.created_at",
            params![solo, terms, privacy],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    });
    assert_eq!(recorded, 1);
    // An old checkout can resume under a new policy. Never overwrite earlier evidence.
    fixture.conn(|db| {
        db.execute("UPDATE checkout_acceptances SET terms_version = terms_version + 1, accepted_at = 1", []).unwrap();
    });
    for _ in 0..2 {
        assert_eq!(fixture.checkout(&owner, &solo, "1", "14").await, StatusCode::OK);
    }
    assert_eq!(fixture.count("SELECT count(*) FROM checkout_acceptances WHERE accepted_at = 1"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM checkout_acceptances"), 2);
}

#[tokio::test]
async fn checkout_quotes_validated_quantity_and_enforces_a_trial_per_owner() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let other = fixture.owner("owner_bob");
    let solo = fixture.reserve("owner_alice", "solo", 1);
    let team = fixture.reserve("owner_alice", "team", 2);
    assert_eq!(fixture.checkout(&owner, &solo, "2", "14").await, StatusCode::CONFLICT);
    assert_eq!(fixture.checkout(&owner, &team, "1", "14").await, StatusCode::CONFLICT);
    assert_eq!(fixture.checkout(&other, &solo, "1", "14").await, StatusCode::NOT_FOUND);
    let path = format!("/workspaces/{team}/checkout");
    assert_eq!(
        fixture
            .post(
                &owner,
                &path,
                "https://evil.test",
                &[
                    ("csrf_token", &owner.1),
                    ("quantity", "2"),
                    ("trial_days", "14"),
                    ("terms_version", "1"),
                    ("privacy_version", "1")
                ]
            )
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    let quote = fixture
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(&path)
                .header(header::HOST, HOST)
                .header(header::COOKIE, &owner.0)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(quote.status(), StatusCode::OK);
    assert_eq!(quote.headers()[header::CONTENT_SECURITY_POLICY], FORM_POLICY);
    let body = to_bytes(quote.into_body(), 65536).await.unwrap();
    let body = std::str::from_utf8(&body).unwrap();
    assert!(body.contains("$50.00 USD") && body.contains("Estimated first charge") && body.contains("requires a card"));

    let (terms, privacy) = crate::ui::checkout_versions();
    let form = body.split_once("<form ").unwrap().1.split_once("</form>").unwrap().0;
    assert!(form.contains(
        r#"By continuing you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy Policy</a>."#
    ));
    for (name, version) in [("terms", terms), ("privacy", privacy)] {
        assert!(form.contains(&format!(r#"name="{name}_version" value="{version}""#)));
        let page = fixture
            .app
            .clone()
            .oneshot(Request::builder().uri(format!("/{name}")).header(header::HOST, HOST).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let document = to_bytes(page.into_body(), 65536).await.unwrap();
        assert!(std::str::from_utf8(&document).unwrap().contains(&format!("<em>Version {version}.</em>")));
    }
    assert_eq!(fixture.count("SELECT count(*) FROM checkout_acceptances"), 0);
    assert_eq!(fixture.checkout(&owner, &solo, "1", "14").await, StatusCode::OK);
    assert_eq!(fixture.checkout(&owner, &team, "2", "0").await, StatusCode::CONFLICT);
    fixture.activate(0, "sub_first", "cus_alice", fixture.since);
    fixture.event("msg_active", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.checkout(&owner, &team, "2", "14").await, StatusCode::CONFLICT);
    assert_eq!(fixture.checkout(&owner, &team, "2", "0").await, StatusCode::OK);
    let fake = fixture.fake.lock().unwrap();
    assert_eq!(fake.checkouts[0]["product_cart"], json!([{"product_id": "pdt_solo", "quantity": 1}]));
    assert_eq!(fake.checkouts[1]["product_cart"], json!([{"product_id": "pdt_team", "quantity": 2}]));
    assert_eq!(fake.checkouts[1]["subscription_data"]["trial_period_days"], 0);
}

#[tokio::test]
async fn new_and_resumed_checkouts_navigate_only_to_the_validated_provider() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    let path = format!("/workspaces/{id}/checkout");
    let (terms, privacy) = crate::ui::checkout_versions();
    let fields = [
        ("csrf_token", owner.1.as_str()),
        ("quantity", "1"),
        ("trial_days", "14"),
        ("terms_version", &terms.to_string()),
        ("privacy_version", &privacy.to_string()),
    ];
    for _ in 0..2 {
        let mut response = fixture.post(&owner, &path, ORIGIN, &fields).await;
        let url = provider_url(&mut response, "Continue to payment").await;
        assert_eq!(url.as_str(), "https://test.checkout.dodopayments.com/session/cks_1");
    }
    assert_eq!(fixture.fake.lock().unwrap().checkouts.len(), 1);
    fixture.conn(|db| {
        db.execute("UPDATE checkout_attempts SET checkout_url = 'https://evil.test/'", []).unwrap();
    });
    assert_eq!(fixture.post(&owner, &path, ORIGIN, &fields).await.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn only_the_bound_billing_owner_can_open_the_portal() {
    let fixture = Fixture::new().await;
    let (id, owner, _) = fixture.start_trial().await;
    let other = fixture.owner("owner_bob");
    let path = format!("/workspaces/{id}/billing-portal");
    for (cookie, expected) in [(&owner.0, StatusCode::OK), (&other.0, StatusCode::NOT_FOUND)] {
        let response = fixture
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&path)
                    .header(header::HOST, HOST)
                    .header(header::COOKIE, cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::OK {
            let body = to_bytes(response.into_body(), 65536).await.unwrap();
            assert!(String::from_utf8_lossy(&body).contains(&format!(r#"action="{path}" method="post""#)));
        }
    }
    assert!(fixture.fake.lock().unwrap().portals.is_empty());
    assert_eq!(fixture.post(&other, &path, ORIGIN, &[("csrf_token", &other.1)]).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(fixture.post(&owner, &path, ORIGIN, &[("csrf_token", "bad")]).await.status(), StatusCode::FORBIDDEN);
    let mut response = fixture.post(&owner, &path, ORIGIN, &[("csrf_token", &owner.1)]).await;
    let url = provider_url(&mut response, "Continue to payment").await;
    assert_eq!(url.as_str(), "https://test.customer.dodopayments.com/session/synthetic");
    assert_eq!(fixture.fake.lock().unwrap().portals, ["cus_alice"]);
}

#[tokio::test]
async fn rejects_mismatched_contracts_duplicate_subscriptions_and_missing_mandates() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    fixture.activate(0, "sub_first", "cus_alice", fixture.since);
    {
        let mut fake = fixture.fake.lock().unwrap();
        fake.subscriptions.get_mut("sub_first").unwrap()["quantity"] = json!(2);
    }
    fixture
        .event("wrong_quantity", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"}))
        .await;
    fixture.drain(fixture.last_delivery()).await;
    {
        let mut fake = fixture.fake.lock().unwrap();
        let sub = fake.subscriptions.get_mut("sub_first").unwrap();
        sub["quantity"] = json!(1);
        sub["payment_method_id"] = Value::Null;
    }
    fixture.event("no_mandate", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(fixture.last_delivery()).await;
    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["payment_method_id"] = json!("pm_card");
    fixture
        .event(
            "wrong_customer",
            "subscription.active",
            fixture.since,
            json!({"subscription_id": "sub_first", "customer": {"customer_id": "cus_other"}}),
        )
        .await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.workspace(&id).1, "pending_checkout");
    assert_eq!(fixture.count("SELECT count(*) FROM subscriptions"), 0);
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox WHERE result = 'quarantined'"), 3);

    fixture.event("valid_binding", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(fixture.last_delivery()).await;
    {
        let mut fake = fixture.fake.lock().unwrap();
        let mut duplicate = fake.subscriptions["sub_first"].clone();
        duplicate["subscription_id"] = json!("sub_duplicate");
        fake.subscriptions.insert("sub_duplicate".into(), duplicate);
    }
    fixture
        .event(
            "duplicate_subscription",
            "subscription.active",
            fixture.since,
            json!({"subscription_id": "sub_duplicate"}),
        )
        .await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.workspace(&id).1, "active");
    assert_eq!(fixture.count("SELECT count(*) FROM subscriptions"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM webhook_inbox WHERE result = 'quarantined'"), 4);
}

#[tokio::test]
async fn expired_job_lease_is_reclaimed_and_provider_outage_fails_closed() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.drain(due - DAY).await;
    fixture.conn(|db| {
        db.execute(
            "UPDATE jobs SET lease_token = 'interrupted', lease_until = ?1 WHERE action = 'subscription'",
            [due],
        )
        .unwrap();
    });
    fixture.fake.lock().unwrap().unavailable = true;
    fixture.drain(due - 1).await;
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE lease_token = 'interrupted'"), 1);
    fixture.drain(due).await;
    assert_eq!(fixture.workspace(&id).1, "suspended");
    assert_eq!(fixture.workspace(&id).2, "unprovisioned");
    assert_eq!(
        fixture
            .count("SELECT count(*) FROM jobs WHERE action = 'subscription' AND attempts = 1 AND lease_until IS NULL"),
        1
    );
    fixture.fake.lock().unwrap().unavailable = false;
    let end = fixture.renewal("sub_first", "pay_recovered", due, "succeeded");
    fixture.drain(due + 15).await;
    assert_eq!(fixture.workspace(&id), ("paid".into(), "active".into(), "unprovisioned".into(), Some(end), None));
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 1);
}

#[tokio::test]
async fn failed_initial_mandate_releases_the_attempt_without_consuming_the_trial() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    fixture.activate(0, "sub_first", "cus_alice", fixture.since);
    {
        let mut fake = fixture.fake.lock().unwrap();
        let sub = fake.subscriptions.get_mut("sub_first").unwrap();
        sub["status"] = json!("failed");
        sub["payment_method_id"] = Value::Null;
        fake.payments.get_mut("pay_initial_0").unwrap()["status"] = json!("failed");
    }
    fixture
        .event("msg_initial_failure", "subscription.failed", fixture.since, json!({"subscription_id": "sub_first"}))
        .await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.workspace(&id).1, "pending_checkout");
    assert_eq!(fixture.count("SELECT count(*) FROM owner_trials"), 0);
    assert_eq!(fixture.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 0);
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
}

#[tokio::test]
async fn checkout_enforces_verified_email_and_dodo_product_trial_protection() {
    let fixture = Fixture::new().await;
    let missing = fixture.owner_with_email("missing", None);
    let id = fixture.reserve("missing", "solo", 1);
    assert_eq!(fixture.checkout(&missing, &id, "1", "14").await, StatusCode::FORBIDDEN);

    let first = fixture.owner_with_email("first", Some("alice+first@example.test"));
    let second = fixture.owner_with_email("second", Some("alice+second@example.test"));
    let first_id = fixture.reserve("first", "solo", 1);
    let second_id = fixture.reserve("second", "solo", 1);
    for (index, (owner, workspace, sub, customer, email)) in [
        (&first, &first_id, "sub_one", "cus_one", "alice+first@example.test"),
        (&second, &second_id, "sub_two", "cus_two", "alice+second@example.test"),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(fixture.checkout(owner, workspace, "1", "14").await, StatusCode::OK);
        {
            let fake = fixture.fake.lock().unwrap();
            let body = &fake.checkouts[index];
            assert_eq!(body["customer"]["email"], email);
            assert_eq!(body["feature_flags"]["allow_customer_editing_email"], false);
            assert!(body.get("subscription_data").is_none());
            assert_eq!(body["billing_currency"], "USD");
            assert_eq!(body["feature_flags"]["allow_currency_selection"], false);
        }
        fixture.activate(index, sub, customer, fixture.since);
        fixture.event(sub, "subscription.active", fixture.since, json!({"subscription_id": sub})).await;
        fixture.drain(fixture.last_delivery()).await;
    }
    assert_eq!(fixture.workspace(&first_id).0, "trialing");
    assert_eq!(fixture.workspace(&second_id).0, "paid");
    assert_eq!(fixture.count("SELECT count(*) FROM owner_trials WHERE consumed = 1"), 2);
}

#[tokio::test]
async fn non_usd_charge_is_held_for_refund_review() {
    let fixture = Fixture::new().await;
    let (_, owner, _) = fixture.start_trial().await;
    let id = fixture.reserve("owner_alice", "solo", 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "0").await, StatusCode::OK);
    fixture.activate(1, "sub_wrong_currency", "cus_alice", fixture.since);
    {
        let mut fake = fixture.fake.lock().unwrap();
        let sub = fake.subscriptions.get_mut("sub_wrong_currency").unwrap();
        sub["currency"] = json!("CAD");
        sub["recurring_pre_tax_amount"] = json!(2600);
        let payment = fake.payments.get_mut("pay_initial_1").unwrap();
        payment["currency"] = json!("CAD");
        payment["total_amount"] = json!(2600);
    }
    fixture
        .event(
            "msg_cad",
            "payment.succeeded",
            fixture.since,
            json!({"subscription_id": "sub_wrong_currency", "payment_id": "pay_initial_1"}),
        )
        .await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(
        fixture.count("SELECT count(*) FROM webhook_inbox WHERE delivery_id = 'msg_cad' AND result = 'refund_review'"),
        1
    );
    assert_eq!(fixture.workspace(&id).1, "pending_checkout");
    assert_eq!(fixture.count(
        "SELECT count(*) FROM billing_review WHERE reason = 'non_usd_payment' AND provider_reference = 'pay_initial_1'"
    ), 1);
}

#[tokio::test]
async fn boundary_polls_for_late_settlement_and_suspends_only_after_the_window() {
    let fixture = Fixture::new().await;
    let (id, _, trial_end) = fixture.start_trial().await;
    let due = fixture.renewal("sub_first", "pay_first", trial_end, "succeeded");
    fixture.drain(trial_end).await;
    fixture.drain(due).await;
    assert_eq!(fixture.workspace(&id).1, "active");
    assert_eq!(fixture.count("SELECT run_after FROM jobs WHERE action = 'subscription'"), due + 900);
    let next = fixture.renewal("sub_first", "pay_late", due, "succeeded");
    fixture.drain(due + 900).await;
    assert_eq!(fixture.workspace(&id).3, Some(next));

    fixture.drain(next).await;
    fixture.drain(next + 7200 + DAY).await;
    assert_eq!(fixture.workspace(&id).1, "suspended");
    assert_eq!(fixture.workspace(&id).4, Some(next + 7200 + 30 * DAY));
}

#[tokio::test]
async fn delayed_outage_processing_counts_retention_from_the_access_deadline() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.fake.lock().unwrap().unavailable = true;
    fixture.drain(due + 5 * DAY).await;
    assert_eq!(fixture.workspace(&id).4, Some(due + 30 * DAY));
    assert_eq!(fixture.count("SELECT suspended_at FROM workspaces"), due);
    fixture.drain(due + 6 * DAY).await;
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended'"), 1);
    assert_eq!(fixture.count("SELECT expires_at FROM email_outbox WHERE kind = 'suspended'"), due + 30 * DAY);
}

#[tokio::test]
async fn definitive_checkout_rejection_releases_the_hold_and_restores_the_invite() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let invite = crate::random_token();
    let invite_digest = crate::invites::digest(&invite).unwrap();
    fixture.conn(|db| {
        db.execute(
            "INSERT INTO workspace_invites (id, digest, email, created_at, expires_at)
             VALUES ('invite_fixture', ?1, 'owner_alice@example.test', ?2, ?3)",
            params![invite_digest, fixture.since, fixture.since + DAY],
        )
        .unwrap();
    });
    let fields = [
        ("csrf_token", owner.1.as_str()),
        ("invite", &invite),
        ("display_name", "Fixture"),
        ("slug", "fixture-solo"),
        ("plan", "solo"),
        ("seats", "1"),
    ];
    let reserve = || fixture.post(&owner, "/workspaces", ORIGIN, &fields);
    let reserved_workspace = || {
        fixture.conn(|db| {
            db.query_row("SELECT workspace_id FROM slug_reservations", [], |r| r.get::<_, String>(0)).unwrap()
        })
    };
    assert_eq!(reserve().await.status(), StatusCode::SEE_OTHER);
    let id = reserved_workspace();
    assert_eq!(fixture.count("SELECT count(*) FROM workspace_invites WHERE used_at IS NOT NULL"), 1);
    fixture.fake.lock().unwrap().reject_checkout = true;
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(fixture.count("SELECT count(*) FROM checkout_attempts WHERE state = 'closed'"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM owner_trials"), 0);
    assert_eq!(fixture.count("SELECT count(*) FROM slug_reservations"), 0);
    assert_eq!(fixture.count("SELECT count(*) FROM jobs"), 0);
    assert_eq!(reserve().await.status(), StatusCode::SEE_OTHER);
    let second = reserved_workspace();
    assert_ne!(second, id);
    assert_eq!(fixture.checkout(&owner, &second, "1", "14").await, StatusCode::OK);
}

#[tokio::test]
async fn ambiguous_checkout_with_two_matching_subscriptions_stays_in_conflict() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    fixture.fake.lock().unwrap().lose_checkout_response = true;
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::SERVICE_UNAVAILABLE);
    fixture.activate(0, "sub_one", "cus_alice", fixture.since);
    {
        let mut fake = fixture.fake.lock().unwrap();
        let mut duplicate = fake.subscriptions["sub_one"].clone();
        duplicate["subscription_id"] = json!("sub_duplicate");
        fake.subscriptions.insert("sub_duplicate".into(), duplicate);
    }
    fixture.drain(fixture.since + 90).await;
    fixture.event("msg_one", "subscription.active", fixture.since, json!({"subscription_id": "sub_one"})).await;
    fixture.drain(fixture.since + 105).await;
    assert_eq!(
        fixture.count("SELECT count(*) FROM webhook_inbox WHERE delivery_id = 'msg_one' AND result = 'refund_review'"),
        1
    );
    assert_eq!(fixture.count("SELECT count(*) FROM owner_trials"), 1);
    assert_eq!(fixture.count("SELECT count(*) FROM slug_reservations"), 1);
    assert_eq!(fixture.workspace(&id).1, "pending_checkout");
    assert_eq!(
        fixture.count(
            "SELECT count(*) FROM billing_review WHERE reason = 'checkout_subscription_conflict'
          AND provider_reference IN ('sub_one', 'sub_duplicate')"
        ),
        2
    );
}

#[tokio::test]
async fn reordered_past_due_update_keeps_the_shorter_provider_deadline() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    let deadline = due + 2 * DAY;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    fixture.drain(due).await;
    assert_eq!(fixture.count("SELECT expires_at FROM email_outbox WHERE kind = 'payment_failed'"), due + 7 * DAY);
    fixture
        .event(
            "msg_update_first",
            "subscription.updated",
            due + 60,
            json!({"subscription_id": "sub_first", "status": "past_due", "next_billing_date": stamp(due),
               "past_due_ends_at": stamp(deadline)}),
        )
        .await;
    fixture.drain(due + 60).await;
    assert_eq!(fixture.workspace(&id).3, Some(deadline));
    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("past_due");
    fixture
        .event(
            "msg_entry_late",
            "subscription.past_due",
            due,
            json!({"subscription_id": "sub_first", "status": "past_due", "next_billing_date": stamp(due)}),
        )
        .await;
    fixture.drain(due + DAY).await;
    assert_eq!(fixture.workspace(&id).3, Some(deadline));
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_failed'"), 1);
    assert_eq!(fixture.count("SELECT expires_at FROM email_outbox WHERE kind = 'payment_failed'"), deadline);
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_deadline_changed'"), 0);
    let notice = crate::email::tests::send_one(&fixture.state.db, due + DAY).await;
    assert!(notice["text"].as_str().unwrap().contains(&notice_date(deadline)));
    assert!(!notice["text"].as_str().unwrap().contains(&notice_date(due + 7 * DAY)));
}

fn notice_date(at: i64) -> String {
    Timestamp::from_second(at).unwrap().strftime("%d %B %Y at %H:%M:%S UTC").to_string()
}

async fn shorter_grace_after_attempt(lost_response: bool) {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    fixture.drain(due).await;
    let original = crate::email::tests::attempt_one(&fixture.state.db, due, lost_response).await;
    let old_date = notice_date(due + 7 * DAY);
    assert!(original["text"].as_str().unwrap().contains(&old_date));

    let deadline = due + 2 * DAY;
    let change = json!({"subscription_id": "sub_first", "status": "past_due", "next_billing_date": stamp(due),
        "past_due_ends_at": stamp(deadline)});
    for (delivery, at) in [("msg_shortened", due + 30), ("msg_repeated", due + 90)] {
        assert_eq!(fixture.event(delivery, "subscription.updated", at, change.clone()).await, StatusCode::NO_CONTENT);
        fixture.drain(at).await;
        assert_eq!(fixture.workspace(&id).3, Some(deadline));
        if delivery == "msg_shortened" {
            let correction = crate::email::tests::retry_one(&fixture.state.db, at).await;
            assert_eq!(correction["subject"], "Your KRNL Cloud payment deadline has changed");
            for body in [&correction["text"], &correction["html"]] {
                assert!(body.as_str().unwrap().contains(&notice_date(deadline)));
                assert!(!body.as_str().unwrap().contains(&old_date));
            }
        }
    }
    assert_eq!(fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_deadline_changed'"), 1);
    assert_eq!(
        fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_deadline_changed' AND state = 'sent'"),
        1
    );
    let expected = if lost_response { "superseded" } else { "sent" };
    fixture.conn(|conn| {
        let state: String =
            conn.query_row("SELECT state FROM email_outbox WHERE kind = 'payment_failed'", [], |r| r.get(0)).unwrap();
        assert_eq!(state, expected);
    });
    crate::email::tests::assert_no_delivery(&fixture.state.db, due + 90).await;
}

#[tokio::test]
async fn shorter_grace_after_a_lost_response_supersedes_the_original_and_sends_one_correction() {
    shorter_grace_after_attempt(true).await;
}

#[tokio::test]
async fn shorter_grace_after_delivery_sends_one_correction() {
    shorter_grace_after_attempt(false).await;
}

#[tokio::test]
async fn worker_supersedes_a_payment_notice_with_an_obsolete_deadline() {
    let fixture = Fixture::new().await;
    let (_, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    fixture.drain(due).await;
    crate::email::tests::attempt_one(&fixture.state.db, due, true).await;
    fixture.conn(|conn| {
        conn.execute("UPDATE subscriptions SET grace_end = ?1 WHERE current = 1", [due + DAY]).unwrap();
    });

    crate::email::tests::assert_no_delivery(&fixture.state.db, due + 30).await;
    assert_eq!(
        fixture.count("SELECT count(*) FROM email_outbox WHERE kind = 'payment_failed' AND state = 'superseded'"),
        1
    );
}

#[tokio::test]
async fn checkout_checks_provider_email_on_binding_and_before_reusing_a_customer() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    fixture.activate(0, "sub_first", "cus_alice", fixture.since);
    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["customer"]["email"] =
        json!("shared@example.test");
    fixture.event("msg_shared", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.count("SELECT count(*) FROM subscriptions"), 0);
    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["customer"]["email"] =
        json!("owner_alice@example.test");
    fixture.event("msg_verified", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.count("SELECT count(*) FROM subscriptions"), 1);

    let other = fixture.reserve("owner_alice", "team", 2);
    fixture.fake.lock().unwrap().customers.insert("cus_alice".into(), "shared@example.test".into());
    assert_eq!(fixture.checkout(&owner, &other, "2", "0").await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(fixture.fake.lock().unwrap().checkouts.len(), 1);
}

#[tokio::test]
async fn verified_billing_suspension_revokes_an_open_gateway_stream() {
    check_billing_suspension(false, false).await;
}

#[tokio::test]
async fn unverified_entitlement_expiry_revokes_an_open_gateway_stream() {
    check_billing_suspension(true, false).await;
}

#[tokio::test]
async fn paid_recovery_preserves_a_claimed_purge_for_review() {
    check_billing_suspension(false, true).await;
}

async fn check_billing_suspension(provider_unavailable: bool, purge_claimed: bool) {
    use http_body_util::BodyExt;

    let f = Fixture::new().await;
    let (id, _, due) = f.start_trial().await;
    let core = Server::start(
        Router::new().route("/probe-upload", axum::routing::post(|req| echo_upload(req, Arc::new(Notify::new())))),
    )
    .await;
    let gateway = Server::start(f.app.clone()).await;
    f.conn(|conn| {
        conn.execute("UPDATE workspaces SET slug = 'managed' WHERE id = ?1", [&id]).unwrap();
        conn.execute(
            "INSERT INTO resources (workspace_id, provision_step, provision_generation, upstream_addr)
             VALUES (?1, 'complete', 1, ?2)",
            params![id, core.address.to_string()],
        )
        .unwrap();
    });
    let (mut stream, _upload) = open_stream(&gateway, "managed.krnlcloud.test").await;

    {
        let mut provider = f.fake.lock().unwrap();
        provider.unavailable = provider_unavailable;
        provider.subscriptions.get_mut("sub_first").unwrap()["status"] = json!("on_hold");
    }
    f.drain(due).await;
    let frame = timeout(Duration::from_secs(2), stream.frame()).await.expect("billing left the stream open");
    assert!(frame.is_none_or(|frame| frame.is_err()));
    assert_eq!(f.workspace(&id).1, "suspended");
    assert_eq!(f.workspace(&id).4, None);
    assert_eq!(f.count("SELECT generation FROM workspaces"), 2);
    assert_eq!(f.count("SELECT provision_generation FROM resources"), 2);
    assert_eq!(
        f.count("SELECT count(*) FROM jobs WHERE action = 'suspend' AND generation = 2 AND lease_token IS NULL"),
        1
    );
    assert_eq!(f.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended'"), 0);

    f.conn(|conn| {
        conn.execute(
            "INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after, attempts)
             VALUES ('test', 'purge', ?1, ?1, 2, ?2, ?3)",
            params![id, due, purge_claimed],
        )
        .unwrap();
    });
    {
        let mut provider = f.fake.lock().unwrap();
        provider.unavailable = false;
        provider.subscriptions.get_mut("sub_first").unwrap()["status"] = json!("active");
    }
    let end = f.renewal("sub_first", "pay_recovered", due, "succeeded");
    f.event("msg_recovered", "subscription.active", due, json!({"subscription_id": "sub_first"})).await;
    f.drain(due.max(f.last_delivery())).await;
    assert_eq!(f.workspace(&id).1, "suspended");
    assert_eq!(f.workspace(&id).3, Some(end));
    assert_eq!(
        f.count("SELECT count(*) FROM jobs WHERE action = 'resume' AND generation = 2"),
        i64::from(!purge_claimed)
    );
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action = 'purge'"), i64::from(purge_claimed));
    assert_eq!(
        f.count("SELECT count(*) FROM resources WHERE lifecycle_review = 'workspace removal was already claimed'"),
        i64::from(purge_claimed)
    );
}

#[tokio::test]
async fn a_generation_change_during_verification_requeues_the_same_subscription_job() {
    let f = Fixture::new().await;
    let (id, _, due) = f.start_trial().await;
    f.conn(|conn| {
        conn.execute("UPDATE jobs SET run_after = ?1 WHERE action <> 'subscription'", [due + 1]).unwrap();
    });
    let job_id = f.count("SELECT id FROM jobs WHERE action = 'subscription'");
    let (reached, waiting) = oneshot::channel();
    let (resume, paused) = oneshot::channel();
    f.fake.lock().unwrap().pause_payments = Some((reached, paused));

    let billing = f.state.billing.as_deref().unwrap();
    let tick = queue::tick(&f.state.db, billing, None, &f.state.gateway, move || due);
    tokio::pin!(tick);
    tokio::select! {
        check = waiting => check.unwrap(),
        result = &mut tick => panic!("job finished before fetching payments: {result:?}"),
    }
    f.state
        .db
        .with_connection(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            assert_eq!(crate::lifecycle::revoke_ingress(&tx, &id, 1)?, 2);
            tx.commit()?;
            Ok(())
        })
        .unwrap();
    resume.send(()).unwrap();
    assert!(tick.await.unwrap());
    assert_eq!(f.count("SELECT id FROM jobs WHERE action = 'subscription'"), job_id);
    assert_eq!(f.count("SELECT generation FROM jobs WHERE action = 'subscription'"), 2);
    assert_eq!(f.count("SELECT run_after FROM jobs WHERE action = 'subscription' AND lease_token IS NULL"), due);
    assert_eq!(f.workspace(&id).0, "trialing");
}

#[tokio::test]
async fn checkout_and_portal_use_the_same_protected_document_as_the_dashboard() {
    let fixture = Fixture::new().await;
    let (active, owner, _) = fixture.start_trial().await;
    let pending = fixture.reserve("owner_alice", "solo", 1);
    for path in [format!("/workspaces/{active}/billing-portal"), format!("/workspaces/{pending}/checkout")] {
        let request = Request::builder()
            .uri(path)
            .header(header::HOST, HOST)
            .header(header::COOKIE, &owner.0)
            .body(Body::empty())
            .unwrap();
        let response = fixture.app.clone().oneshot(request).await.unwrap();
        crate::tests::ui_tests::check_page(response, StatusCode::OK, "same-origin").await;
    }
}

// Dodo sends `"metadata": null` on checkout session events. This is the shape of a live
// delivery that was refused, with made-up values.
#[tokio::test(start_paused = true)]
async fn checkout_session_events_with_null_metadata_are_accepted_and_ignored() {
    let f = Fixture::new().await;
    for (delivery, kind, status) in [
        ("msg_created", "checkout_session.created", "open"),
        ("msg_updated", "checkout_session.updated", "open"),
        ("msg_expired", "checkout_session.expired", "expired"),
    ] {
        let data = json!({
            "billing_address": {"city": null, "country": "SG", "state": null, "street": null, "zipcode": null},
            "billing_currency": null, "checkout_session_id": "cks_elsewhere",
            "created_at": "2026-12-31T16:32:41.097568Z", "customer_email": null, "customer_id": null,
            "customer_name": null, "discount_codes": ["LAUNCH"], "expires_at": "2027-01-01T16:32:41.064801Z",
            "metadata": null, "origin": "merchant", "payload_type": "CheckoutSession", "payment_id": null,
            "payment_status": null, "product_cart": [{"amount": null, "product_id": "pdt_elsewhere", "quantity": 1}],
            "session_type": "one_time", "status": status, "updated_at": "2026-12-31T16:32:44.241716Z",
        });
        assert_eq!(f.event(delivery, kind, f.since, data).await, StatusCode::NO_CONTENT, "{kind}");
    }
    f.drain(f.since).await;
    assert_eq!(f.count("SELECT count(*) FROM webhook_inbox WHERE result = 'ignored'"), 3);
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action = 'webhook'"), 0);
}

#[tokio::test(start_paused = true)]
async fn a_verified_webhook_still_arrives_when_public_requests_are_limited() {
    let f = Fixture::new().await;
    for path in ["/login", "/device/authorize", "/pricing"] {
        let limit = if path == "/pricing" { crate::limits::PAGES } else { crate::limits::STARTS };
        for n in 0..=limit {
            let req = Request::builder().uri(path).header(header::HOST, HOST).body(Body::empty()).unwrap();
            let response = f.app.clone().oneshot(req).await.unwrap();
            assert_eq!(response.status() == StatusCode::TOO_MANY_REQUESTS, n == limit);
        }
    }
    assert_eq!(
        f.event("msg_active", "subscription.active", f.since, json!({"subscription_id": "sub_first"})).await,
        StatusCode::NO_CONTENT
    );
}
