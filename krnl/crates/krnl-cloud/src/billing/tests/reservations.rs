use super::*;

impl Fixture {
    async fn cancel(&self, owner: &(String, String), id: &str) -> StatusCode {
        self.post(owner, &format!("/workspaces/{id}/cancel-reservation"), ORIGIN, &[("csrf_token", &owner.1)])
            .await
            .status()
    }

    pub(super) async fn status_response(&self, owner: &(String, String), id: &str, accept: &str) -> Response {
        let request = Request::get(format!("/workspaces/{id}/status"))
            .header(header::HOST, HOST)
            .header(header::COOKIE, &owner.0)
            .header(header::ACCEPT, accept)
            .body(Body::empty())
            .unwrap();
        self.app.clone().oneshot(request).await.unwrap()
    }
}

#[tokio::test]
async fn only_the_owner_can_cancel_by_post_with_csrf() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let other = f.owner("other");
    let id = f.reserve("owner", "solo", 1);
    let path = format!("/workspaces/{id}/cancel-reservation");
    let get =
        Request::get(&path).header(header::HOST, HOST).header(header::COOKIE, &owner.0).body(Body::empty()).unwrap();
    assert_eq!(f.app.clone().oneshot(get).await.unwrap().status(), StatusCode::METHOD_NOT_ALLOWED);
    for (origin, token) in [(ORIGIN, "wrong"), ("https://other.test", owner.1.as_str())] {
        assert_eq!(f.post(&owner, &path, origin, &[("csrf_token", token)]).await.status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(f.cancel(&other, &id).await, StatusCode::CONFLICT);
    assert_eq!(f.cancel(&owner, "missing").await, StatusCode::CONFLICT);
    assert_eq!(f.count("SELECT count(*) FROM slug_reservations"), 1);
    let grant = f.grant("owner", 1, None);
    assert!(f.review(&owner, &id).await.contains(&grant));
    assert_eq!(f.cancel(&owner, &id).await, StatusCode::SEE_OTHER);
    assert_eq!(f.cancel(&owner, &id).await, StatusCode::CONFLICT);
    assert_eq!(f.start_comp(&owner, &id, &grant, "1").await, StatusCode::CONFLICT);
    let next = f.reserve("owner", "solo", 1);
    assert_eq!(f.start_comp(&owner, &next, &grant, "1").await, StatusCode::SEE_OTHER);
    assert_eq!(f.cancel(&owner, &next).await, StatusCode::CONFLICT);
    assert_eq!(f.count("SELECT count(*) FROM comp_grants WHERE accepted_at IS NOT NULL"), 1);
    assert_eq!(
        f.count("SELECT count(*) FROM audit WHERE actor_id='owner' AND event='workspace.reservation_cancelled'"),
        1
    );
}

#[tokio::test]
async fn cancellation_refuses_lapsed_paid_or_provisioned_workspaces() {
    let f = Fixture::new().await;
    let (subscribed, owner, _) = f.start_trial().await;
    assert_eq!(f.cancel(&owner, &subscribed).await, StatusCode::CONFLICT);
    for sql in [
        "UPDATE slug_reservations SET expires_at=0 WHERE workspace_id=?1",
        "UPDATE workspaces SET access_state='suspended' WHERE id=?1",
        "UPDATE workspaces SET billing_state='paid' WHERE id=?1",
        "UPDATE workspaces SET billing_access_until=1 WHERE id=?1",
        "UPDATE workspaces SET slug='assigned' WHERE id=?1",
        "UPDATE workspaces SET observed_state='ready' WHERE id=?1",
        "INSERT INTO resources(workspace_id) VALUES (?1)",
        "INSERT INTO jobs(environment,action,reference,workspace_id,generation,run_after) VALUES('test','provision',?1,?1,1,0)",
        "UPDATE subscriptions SET current=0, workspace_id=?1",
    ] {
        let id = f.reserve("owner_alice", "solo", 1);
        f.conn(|c| c.execute(sql, [&id]).unwrap());
        assert_eq!(f.cancel(&owner, &id).await, StatusCode::CONFLICT, "{sql}");
    }
    assert_eq!(f.count("SELECT count(*) FROM audit WHERE event='workspace.reservation_cancelled'"), 0);
    assert_eq!(f.count("SELECT count(*) FROM owner_trials WHERE consumed=1"), 1);
}

#[tokio::test]
async fn cancelled_checkout_releases_the_slug_and_only_its_unused_trial() {
    let f = Fixture::configured(None, crate::db::Admission::Open).await;
    let owner = f.owner("owner");
    let fields = [
        ("csrf_token", owner.1.as_str()),
        ("display_name", "Studio"),
        ("slug", "studio"),
        ("plan", "solo"),
        ("seats", "1"),
    ];
    let reserve = || f.post(&owner, "/workspaces", ORIGIN, &fields);
    let current = || {
        f.conn(|c| c.query_row("SELECT workspace_id FROM slug_reservations", [], |r| r.get::<_, String>(0)).unwrap())
    };
    assert_eq!(reserve().await.status(), StatusCode::SEE_OTHER);
    let id = current();
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    let grant = f.grant("owner", 1, None);
    assert!(!f.review(&owner, &id).await.contains(&grant));
    assert!(!f.page(&owner, "/").await.contains("open checkout is still holding"));
    f.conn(|c| c.execute("UPDATE slug_reservations SET expires_at=?1", [f.since]).unwrap());
    let dashboard = f.page(&owner, "/").await;
    assert!(dashboard.contains("open checkout is still holding") && dashboard.contains("Cancel reservation"));
    assert_eq!(f.cancel(&owner, &id).await, StatusCode::SEE_OTHER);
    assert!(!f.page(&owner, "/").await.contains(&id));
    assert_eq!(f.count("SELECT count(*) FROM slug_reservations"), 0);
    assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state='closed' AND checkout_url IS NULL"), 1);
    assert_eq!(f.count("SELECT count(*) FROM checkout_acceptances"), 1);
    assert_eq!(f.count("SELECT count(*) FROM audit WHERE event IN ('workspace.reserved','billing.checkout_started','workspace.reservation_cancelled')"), 3);
    assert_eq!(f.count("SELECT count(*) FROM owner_trials"), 0);
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::CONFLICT);
    assert_eq!(reserve().await.status(), StatusCode::SEE_OTHER);
    let replacement = current();
    assert_ne!(id, replacement);
    assert!(f.review(&owner, &replacement).await.contains(&grant));
    f.revoke(&grant, f.since);
    assert_eq!(f.checkout(&owner, &replacement, "1", "14").await, StatusCode::OK);
    f.activate(0, "sub_old", "cus_old", f.since);
    f.drain(f.since + 60).await;
    assert_eq!(f.count("SELECT count(*) FROM owner_trials WHERE consumed=0"), 1);
    assert_eq!(f.count("SELECT count(*) FROM subscriptions"), 0);
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action='provision'"), 0);
    assert_eq!(f.fake.lock().unwrap().subscriptions["sub_old"]["status"], "cancelled");
    assert_eq!(current(), replacement);
}

#[tokio::test]
async fn a_late_charge_goes_to_refund_review_even_after_polling_ends() {
    for webhook in [false, true] {
        let f = Fixture::new().await;
        let (_, owner, _) = f.start_trial().await;
        let id = f.reserve("owner_alice", "solo", 1);
        assert_eq!(f.checkout(&owner, &id, "1", "0").await, StatusCode::OK);
        assert_eq!(f.cancel(&owner, &id).await, StatusCode::SEE_OTHER);
        if webhook {
            f.drain(f.since + DAY + 60).await;
            assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action='checkout'"), 0);
        }
        f.activate(1, "sub_late", "cus_alice", f.since + 30);
        assert_eq!(f.fake.lock().unwrap().payments["pay_initial_1"]["total_amount"], 1900);
        if webhook {
            assert_eq!(
                f.event("msg_late", "payment.succeeded", f.since + 30, json!({"payment_id":"pay_initial_1"})).await,
                StatusCode::NO_CONTENT
            );
        }
        f.drain(f.since + DAY + 120).await;
        assert_eq!(f.fake.lock().unwrap().subscriptions["sub_late"]["status"], "cancelled");
        assert_eq!(f.count("SELECT count(*) FROM billing_review WHERE provider_reference='sub_late' AND reason='cancelled_reservation'"), 1);
        assert_eq!(f.count("SELECT count(*) FROM subscriptions WHERE subscription_id='sub_late'"), 0);
        assert_eq!(f.count("SELECT count(*) FROM owner_trials WHERE consumed=1"), 1);
        assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action='provision'"), 1);
        assert_eq!(f.workspace(&id).1, "reservation_expired");
    }
}

#[tokio::test]
async fn cancellation_during_verification_cannot_provision() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let id = f.reserve("owner", "solo", 1);
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    f.activate(0, "sub_race", "cus_race", f.since);
    let (reached, waiting) = oneshot::channel();
    let (resume, paused) = oneshot::channel();
    f.fake.lock().unwrap().pause_payments = Some((reached, paused));
    let at = f.since + 60;
    let tick = queue::tick(&f.state.db, f.state.billing.as_deref().unwrap(), None, &f.state.gateway, move || at);
    tokio::pin!(tick);
    tokio::select! {
        check = waiting => check.unwrap(),
        result = &mut tick => panic!("job finished before fetching payments: {result:?}"),
    }
    assert_eq!(f.cancel(&owner, &id).await, StatusCode::SEE_OTHER);
    resume.send(()).unwrap();
    assert!(tick.await.unwrap());
    assert_eq!(f.count("SELECT count(*) FROM billing_review WHERE provider_reference='sub_race'"), 1);
    f.drain(at + 60).await;
    assert_eq!(f.fake.lock().unwrap().subscriptions["sub_race"]["status"], "cancelled");
    assert_eq!(f.count("SELECT count(*) FROM subscriptions"), 0);
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action='provision'"), 0);
}

#[tokio::test]
async fn status_negotiates_owner_html_and_preserves_json() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let other = f.owner("other");
    let id = f.reserve("owner", "team", 4);
    f.grant("owner", 4, None);
    f.conn(|c| c.execute("UPDATE workspaces SET display_name='<Studio>'", []).unwrap());
    for accept in ["application/json", "*/*", "text/html;q=0, application/json"] {
        let response = f.status_response(&owner, &id, accept).await;
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(response.headers()[header::VARY], "Accept");
        let body: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["status"], "pending_checkout");
        assert_eq!(body["id"], id);
        assert!(body.get("comp").is_none());
    }
    assert_eq!(f.status_response(&other, &id, "text/html").await.status(), StatusCode::NOT_FOUND);
    let response = f.status_response(&owner, &id, "text/html, */*").await;
    let html = crate::tests::ui_tests::check_page(response, StatusCode::OK, "same-origin").await;
    for text in [
        "<h1>&lt;Studio&gt;<i ",
        "Pending checkout",
        ".krnlcloud.test · Team · 4 seats",
        "Free with no end date.",
        "No card required.",
        "Review checkout",
        "Cancel reservation",
        &owner.1,
    ] {
        assert!(html.contains(text), "{text}");
    }
    assert!(!html.contains("<Studio>"));
}

#[tokio::test]
async fn a_payment_visible_before_its_subscription_is_reviewed_even_with_a_lost_checkout_reply() {
    for lost in [false, true] {
        let f = Fixture::new().await;
        let owner = f.owner("owner");
        let id = f.reserve("owner", "solo", 1);
        f.fake.lock().unwrap().lose_checkout_response = lost;
        let result = f.checkout(&owner, &id, "1", "14").await;
        assert_eq!(result, if lost { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK });
        assert_eq!(f.cancel(&owner, &id).await, StatusCode::SEE_OTHER);
        f.activate(0, "sub_later", "cus_later", f.since + 30);
        let sub = {
            let mut fake = f.fake.lock().unwrap();
            let payment = fake.payments.get_mut("pay_initial_0").unwrap();
            payment["subscription_id"] = Value::Null;
            payment["total_amount"] = json!(1900);
            fake.subscriptions.remove("sub_later").unwrap()
        };
        f.drain(f.since + DAY + 300).await;
        let reviews = "SELECT count(*) FROM billing_review WHERE provider_reference='pay_initial_0' AND reason='cancelled_reservation'";
        assert_eq!(f.count(reviews), 1);
        assert_eq!(
            f.event("msg_paid", "payment.succeeded", f.since, json!({"payment_id":"pay_initial_0"})).await,
            StatusCode::NO_CONTENT
        );
        f.drain(f.since + DAY + 301).await;
        assert_eq!(f.count(reviews), 1);
        assert_eq!(f.count("SELECT count(*) FROM webhook_inbox WHERE result='refund_review'"), 1);
        {
            let mut fake = f.fake.lock().unwrap();
            fake.payments.get_mut("pay_initial_0").unwrap()["subscription_id"] = json!("sub_later");
            fake.subscriptions.insert("sub_later".into(), sub);
        }
        f.drain(f.since + DAY + 600).await;
        assert_eq!(f.fake.lock().unwrap().subscriptions["sub_later"]["status"], "cancelled");
        assert_eq!(f.count("SELECT count(*) FROM jobs"), 0);
    }
}
