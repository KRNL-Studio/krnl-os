use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine};
use jiff::Timestamp;
use krnl_store::rusqlite::{params, Connection};
use serde_json::{json, Value};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

use super::queue;
use super::DAY;
use crate::{dashboard_router, now, Config, Dashboard, SESSION_COOKIE};

const HOST: &str = "app.krnlcloud.test";
const ORIGIN: &str = "https://app.krnlcloud.test";
const KEY: &str = "synthetic-local-dodo-api-key";
const SIGNING_KEY: &[u8] = &[23; 32];

#[derive(Default)]
struct FakeState {
    checkouts: Vec<Value>,
    sessions: HashMap<String, Value>,
    subscriptions: HashMap<String, Value>,
    payments: HashMap<String, Value>,
    refunds: HashMap<String, Value>,
    portals: Vec<String>,
    lose_checkout_response: bool,
    unavailable: bool,
}

async fn dodo(State(state): State<Arc<Mutex<FakeState>>>, req: Request) -> Response {
    assert_eq!(req.headers()[header::AUTHORIZATION], format!("Bearer {KEY}"));
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    let segments = path.trim_start_matches('/').split('/').collect::<Vec<_>>();
    let query: HashMap<_, _> = url::form_urlencoded::parse(parts.uri.query().unwrap_or("").as_bytes()).collect();
    let body = to_bytes(body, 16 * 1024).await.unwrap();
    let mut state = state.lock().unwrap();
    if state.unavailable {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let answer = match (parts.method, segments.as_slice()) {
        (Method::POST, ["checkouts"]) => {
            let request: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request["product_cart"].as_array().unwrap().len(), 1);
            assert_eq!(request["return_url"], format!("{ORIGIN}/"));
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
        (Method::GET, ["payments", id]) => state.payments.get(*id).cloned(),
        (Method::GET, ["refunds", id]) => state.refunds.get(*id).cloned(),
        (Method::GET, ["subscriptions"]) => {
            let after = query["created_at_gte"].parse::<Timestamp>().unwrap();
            Some(json!({ "items": state.subscriptions.values().filter(|item| {
                item["product_id"] == query["product_id"].as_ref()
                    && item["created_at"].as_str().unwrap().parse::<Timestamp>().unwrap() >= after
            }).collect::<Vec<_>>() }))
        }
        (Method::GET, ["payments"]) => Some(json!({
            "items": state.payments.values().filter(|item| item["subscription_id"] == query["subscription_id"].as_ref()).collect::<Vec<_>>()
        })),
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
    _dir: tempfile::TempDir,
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
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Mutex::new(FakeState::default()));
        let router = Router::new().fallback(dodo).with_state(fake.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let config = [
            ("KRNL_CLOUD_DB_PATH", dir.path().join("billing.db").to_str().unwrap().into()),
            ("KRNL_CLOUD_DB_KEY_HEX", "12".repeat(32)),
            ("KRNL_CLOUD_COOKIE_KEY_HEX", "34".repeat(32)),
            ("KRNL_CLOUD_BASE_DOMAIN", "krnlcloud.test".into()),
            ("KRNL_CLOUD_CALLBACK_URL", format!("{ORIGIN}/auth/callback")),
            ("KRNL_CLOUD_LOGOUT_RETURN_URL", format!("{ORIGIN}/")),
            ("KRNL_CLOUD_WORKOS_CLIENT_ID", "client_fixture".into()),
            ("KRNL_CLOUD_WORKOS_ISSUER", "https://api.workos.com/user_management/client_fixture".into()),
            ("KRNL_WORKOS_API_KEY", "synthetic-workos-key".into()),
            ("KRNL_CLOUD_DODO_MODE", "test".into()),
            ("KRNL_CLOUD_DODO_TEST_BASE_URL", base),
            ("KRNL_CLOUD_DODO_TEST_API_KEY", KEY.into()),
            ("KRNL_CLOUD_DODO_TEST_WEBHOOK_SECRET", format!("whsec_{}", STANDARD.encode(SIGNING_KEY))),
            ("KRNL_CLOUD_DODO_TEST_SOLO_PRODUCT_ID", "pdt_solo".into()),
            ("KRNL_CLOUD_DODO_TEST_TEAM_PRODUCT_ID", "pdt_team".into()),
        ];
        let config =
            Config::read(|key| config.iter().find(|(name, _)| key == *name).map(|(_, value)| value.clone())).unwrap();
        let state = Arc::new(Dashboard::new(config).unwrap());
        let app = dashboard_router(state.clone());
        Self { _dir: dir, _server: server, app, state, fake, since: now() }
    }

    fn conn<T>(&self, f: impl FnOnce(&Connection) -> T) -> T {
        self.state.db.with_connection(|conn| Ok(f(conn))).unwrap()
    }

    fn owner(&self, owner: &str) -> (String, String) {
        let token = crate::random_token();
        let digest = crate::keyed_hash(&self.state.session_key, token.as_bytes());
        self.conn(|db| {
            db.execute(
                "INSERT INTO accounts (id, workos_subject, created_at) VALUES (?1, ?1, ?2)",
                params![owner, self.since],
            ).unwrap();
            db.execute(
                "INSERT INTO dashboard_sessions (digest, account_id, refresh_ciphertext, expires_at, workos_sid, access_until)
                 VALUES (?1, ?2, x'00', ?3, 'session_fixture', ?3)",
                params![digest, owner, self.since + DAY],
            ).unwrap();
        });
        (format!("{SESSION_COOKIE}={token}"), self.state.csrf_token(&digest))
    }

    fn reserve(&self, owner: &str, plan: &str, quantity: u32) -> String {
        let id = Uuid::new_v4().to_string();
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
                params![format!("fixture-{}", &id[..8]), id, self.since + 3600],
            )
            .unwrap();
        });
        id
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
        self.post(
            owner,
            &format!("/workspaces/{id}/checkout"),
            ORIGIN,
            &[("csrf_token", &owner.1), ("quantity", quantity), ("trial_days", days)],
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
        let trial = request["subscription_data"]["trial_period_days"].as_i64().unwrap();
        let date = created + trial * DAY;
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
                "customer": { "customer_id": customer }, "product_id": cart["product_id"], "quantity": seats,
                "currency": "USD", "recurring_pre_tax_amount": price, "payment_frequency_count": 1,
                "payment_frequency_interval": "Month", "created_at": stamp(created), "next_billing_date": stamp(date),
                "trial_period_days": trial, "payment_method_id": "pm_card", "cancel_at_next_billing_date": false
            }),
        );
        state.payments.insert(
            payment.clone(),
            json!({
                "payment_id": payment, "customer": { "customer_id": customer }, "status": "succeeded",
                "subscription_id": subscription, "checkout_session_id": session, "payment_method": "card",
                "total_amount": if trial == 0 { price } else { 0 }, "currency": "USD",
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
                "service_periods": [{ "subscription_id": sub, "starts_at": stamp(start),
                                      "ends_at": stamp(end), "proration_factor": "1.00" }]
            }),
        );
        end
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
            if !queue::tick(&self.state.db, billing, move || at).await.unwrap() {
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
        assert_eq!(self.checkout(&owner, &id, "1", "14").await, StatusCode::SEE_OTHER);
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
}

#[tokio::test]
async fn failed_collection_expires_grace_and_sets_retention() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    fixture.renewal("sub_first", "pay_failed", due, "failed");
    let grace_end = due + 7 * DAY;
    assert_eq!(
        fixture.event("msg_failed", "payment.failed", due, json!({"payment_id": "pay_failed"})).await,
        StatusCode::NO_CONTENT
    );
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
    fixture.drain(grace_end).await;
    assert_eq!(
        fixture.workspace(&id),
        ("past_due".into(), "suspended".into(), "unprovisioned".into(), Some(grace_end), Some(grace_end + 30 * DAY))
    );
}

#[tokio::test]
async fn cancellation_honours_the_paid_period_and_recovery_has_no_trial() {
    let fixture = Fixture::new().await;
    let (id, owner, due) = fixture.start_trial().await;
    let until = fixture.renewal("sub_first", "pay_renewal", due, "succeeded");
    fixture.fake.lock().unwrap().subscriptions.get_mut("sub_first").unwrap()["status"] = json!("cancelled");
    fixture.event("msg_cancelled", "subscription.cancelled", due, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(due).await;
    assert_eq!(fixture.workspace(&id).3, Some(until));
    assert_eq!(fixture.checkout(&owner, &id, "1", "0").await, StatusCode::CONFLICT);
    fixture.drain(until - 1).await;
    assert_eq!(fixture.workspace(&id).1, "active");
    fixture.drain(until).await;
    assert_eq!(fixture.workspace(&id).1, "suspended");
    assert_eq!(fixture.checkout(&owner, &id, "1", "0").await, StatusCode::SEE_OTHER);
    assert_eq!(fixture.fake.lock().unwrap().checkouts[1]["customer"]["customer_id"], "cus_alice");
    fixture.activate(1, "sub_recovery", "cus_alice", until);
    assert_eq!(
        fixture.event("msg_recovered", "subscription.active", until, json!({"subscription_id": "sub_recovery"})).await,
        StatusCode::NO_CONTENT,
    );
    fixture.drain(until).await;
    assert_eq!(fixture.workspace(&id).3, Some(until + 30 * DAY));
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
async fn refunds_record_once_without_changing_access_even_when_provider_status_differs() {
    let fixture = Fixture::new().await;
    let (id, _, due) = fixture.start_trial().await;
    let until = fixture.renewal("sub_first", "pay_renewal", due, "succeeded");
    fixture.drain(due).await;
    {
        let mut fake = fixture.fake.lock().unwrap();
        fake.subscriptions.get_mut("sub_first").unwrap()["status"] = json!("on_hold");
        for (id, status) in [("ref_done", "succeeded"), ("ref_failed", "failed")] {
            fake.refunds.insert(
                id.into(),
                json!({
                    "refund_id": id, "payment_id": "pay_renewal", "customer": { "customer_id": "cus_alice" },
                    "status": status, "amount": 1900, "currency": "USD"
                }),
            );
        }
    }
    for (msg, id, kind) in [
        ("msg_refund", "ref_done", "refund.succeeded"),
        ("msg_refund_retry", "ref_done", "refund.succeeded"),
        ("msg_refund_failed", "ref_failed", "refund.failed"),
    ] {
        assert_eq!(
            fixture.event(msg, kind, due, json!({"refund_id": id, "payment_id": "pay_renewal"})).await,
            StatusCode::NO_CONTENT
        );
    }
    fixture.drain(due).await;
    assert_eq!(fixture.count("SELECT count(*) FROM billing_refunds WHERE payment_id = 'pay_renewal'"), 2);
    assert_eq!(fixture.workspace(&id), ("paid".into(), "active".into(), "unprovisioned".into(), Some(until), None));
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
                &[("csrf_token", &owner.1), ("quantity", "2"), ("trial_days", "14")]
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
    let body = to_bytes(quote.into_body(), 8192).await.unwrap();
    let body = std::str::from_utf8(&body).unwrap();
    assert!(body.contains("$50.00 USD") && body.contains("Estimated first charge") && body.contains("requires a card"));

    assert_eq!(fixture.checkout(&owner, &solo, "1", "14").await, StatusCode::SEE_OTHER);
    assert_eq!(fixture.checkout(&owner, &team, "2", "0").await, StatusCode::CONFLICT);
    fixture.activate(0, "sub_first", "cus_alice", fixture.since);
    fixture.event("msg_active", "subscription.active", fixture.since, json!({"subscription_id": "sub_first"})).await;
    fixture.drain(fixture.last_delivery()).await;
    assert_eq!(fixture.checkout(&owner, &team, "2", "14").await, StatusCode::CONFLICT);
    assert_eq!(fixture.checkout(&owner, &team, "2", "0").await, StatusCode::SEE_OTHER);
    let fake = fixture.fake.lock().unwrap();
    assert_eq!(fake.checkouts[0]["product_cart"], json!([{"product_id": "pdt_solo", "quantity": 1}]));
    assert_eq!(fake.checkouts[1]["product_cart"], json!([{"product_id": "pdt_team", "quantity": 2}]));
    assert_eq!(fake.checkouts[1]["subscription_data"]["trial_period_days"], 0);
}

#[tokio::test]
async fn only_the_bound_billing_owner_can_open_the_portal() {
    let fixture = Fixture::new().await;
    let (id, owner, _) = fixture.start_trial().await;
    let other = fixture.owner("owner_bob");
    let path = format!("/workspaces/{id}/billing-portal");
    assert_eq!(fixture.post(&other, &path, ORIGIN, &[("csrf_token", &other.1)]).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(fixture.post(&owner, &path, ORIGIN, &[("csrf_token", "bad")]).await.status(), StatusCode::FORBIDDEN);
    let response = fixture.post(&owner, &path, ORIGIN, &[("csrf_token", &owner.1)]).await;
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let url = Url::parse(response.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    assert_eq!(url.host_str(), Some("test.customer.dodopayments.com"));
    assert_eq!(fixture.fake.lock().unwrap().portals, ["cus_alice"]);
}

#[tokio::test]
async fn rejects_mismatched_contracts_duplicate_subscriptions_and_missing_mandates() {
    let fixture = Fixture::new().await;
    let owner = fixture.owner("owner_alice");
    let id = fixture.reserve("owner_alice", "solo", 1);
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::SEE_OTHER);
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
            .count("SELECT count(*) FROM jobs WHERE action = 'subscription' AND attempts = 1 AND lease_token IS NULL"),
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
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::SEE_OTHER);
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
    assert_eq!(fixture.checkout(&owner, &id, "1", "14").await, StatusCode::SEE_OTHER);
}
