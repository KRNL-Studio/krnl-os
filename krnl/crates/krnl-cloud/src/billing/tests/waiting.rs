//! The status page while its owner waits for a payment or the set-up. It asks for its status, so no press is needed.
use super::*;
use crate::db::Admission;
use crate::tests::ui_tests::{check_copy, check_page};

const SCRIPT: &str = r#"<script src="/workspace-status.js" defer></script>"#;

impl Fixture {
    fn change(&self, id: &str, change: &str) {
        self.conn(|c| c.execute(&format!("UPDATE workspaces SET {change} WHERE id = ?1"), [id]).unwrap());
    }

    fn step(&self, id: &str, step: &str, review: Option<&str>) {
        self.conn(|c| {
            c.execute(
                "INSERT INTO resources (workspace_id, provision_step, provision_generation, provision_review)
                 VALUES (?1, ?2, 1, ?3)",
                params![id, step, review],
            )
            .unwrap()
        });
    }

    async fn asked(&self, owner: &(String, String), id: &str) -> String {
        let answer = self.status_response(owner, id, "application/json").await;
        assert_eq!(answer.status(), StatusCode::OK);
        let body = to_bytes(answer.into_body(), 16 * 1024).await.unwrap();
        serde_json::from_slice::<Value>(&body).unwrap()["status"].as_str().unwrap().to_owned()
    }

    /// The status page at `path`, and its policy.
    async fn status_page(&self, owner: &(String, String), path: &str) -> (String, String) {
        let request = Request::get(path)
            .header(header::HOST, HOST)
            .header(header::COOKIE, &owner.0)
            .header(header::ACCEPT, "text/html")
            .body(Body::empty())
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let policy = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned();
        let html = check_page(response, StatusCode::OK, "same-origin").await;
        check_copy(&html, path);
        (html, policy)
    }
}

/// The page that waits runs one script of ours, and its forms still work.
fn waits(html: &str, policy: &str, status: &str) {
    assert!(html.contains(SCRIPT) && html.matches("<script").count() == 1, "{html}");
    assert!(html.contains(&format!(r#"id="workspace-status" data-status="{status}""#)), "{html}");
    assert_eq!(policy, format!("{FORM_POLICY}; script-src 'self'; connect-src 'self'"));
    // It also works with scripts off.
    assert!(html.contains(">Refresh status</a>"), "{html}");
    if matches!(status, "provisioning" | "active") {
        assert!(html.contains("This page updates automatically."));
        assert!(html.contains("When it’s ready, choose <strong>Open workspace</strong>."));
        assert!(!html.contains(">Open workspace</a>"));
        let (secondary, _) = html.split_once(r#"<div class="primary">"#).unwrap();
        assert!(secondary.contains(">Refresh status</a>"));
    }
}

#[tokio::test]
async fn only_a_page_that_waits_asks_for_its_status() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let active = "access_state = 'active', billing_state = 'paid', billing_access_until = 1 << 60";
    for (status, title, plan, change, step, waiting) in [
        ("pending_checkout", "Pending checkout", "solo", "", None, true),
        ("active", "Active", "team", active, None, true),
        ("active", "Active", "solo", active, None, false),
        ("ready", "Ready", "team", active, Some(("complete", None)), false),
        ("needs_attention", "Needs review", "solo", active, Some(("volume", Some("failed"))), false),
        ("suspended", "Suspended", "solo", "access_state = 'suspended'", None, false),
        ("reservation_expired", "Reservation expired", "solo", "access_state = 'reservation_expired'", None, false),
        ("deleting", "Deletion in progress", "solo", "access_state = 'deleting'", None, false),
        ("deleted", "Deleted", "solo", "access_state = 'deleted'", None, false),
    ] {
        let id = f.reserve("owner", plan, if plan == "solo" { 1 } else { 2 });
        if !change.is_empty() {
            f.change(&id, change);
        }
        if let Some((step, review)) = step {
            f.step(&id, step, review);
        }
        assert_eq!(f.asked(&owner, &id).await, status, "{status}");
        let (html, policy) = f.status_page(&owner, &format!("/workspaces/{id}/status")).await;
        if waiting {
            waits(&html, &policy, status);
        } else {
            assert!(!html.contains("<script") && !html.contains("data-status"), "{status}: {html}");
            assert_eq!(policy, FORM_POLICY, "{status}");
        }
        // A screen reader says the title when the page shows itself again.
        assert!(html.contains(&format!("<title>{title}: Fixture · KRNL Cloud</title>")), "{status}: {html}");
        let other = f.owner(&format!("other-{id}"));
        assert_eq!(f.status_response(&other, &id, "text/html").await.status(), StatusCode::NOT_FOUND);
    }
    let dashboard = f.page(&owner, "/").await;
    assert!(dashboard.contains("Pending checkout") && !dashboard.contains("<script"));
}

#[tokio::test]
async fn somebody_back_from_paying_sees_the_payment_and_the_set_up_arrive() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let id = f.reserve("owner", "solo", 1);
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    let back = f.fake.lock().unwrap().checkouts[0]["return_url"].as_str().unwrap().to_owned();
    let back = format!("{}?subscription_id=sub_first&status=active&email=a%40example.test", &back[ORIGIN.len()..]);

    // The payment has been made and nobody has told us yet.
    f.activate(0, "sub_first", "cus_first", f.since);
    let (html, policy) = f.status_page(&owner, &back).await;
    waits(&html, &policy, "pending_checkout");
    assert!(html.contains("If you have just paid, wait a moment and this page will change."), "{html}");
    // The address is not believed, and looking again starts no second checkout.
    assert_eq!(f.asked(&owner, &id).await, "pending_checkout");
    assert_eq!(f.fake.lock().unwrap().checkouts.len(), 1);

    let paid = json!({"subscription_id": "sub_first"});
    assert_eq!(f.event("msg_active", "subscription.active", f.since, paid).await, StatusCode::NO_CONTENT);
    f.drain(f.last_delivery()).await;
    assert_eq!(f.asked(&owner, &id).await, "provisioning");
    let (html, policy) = f.status_page(&owner, &back).await;
    waits(&html, &policy, "provisioning");
    assert!(html.contains("We’re setting up your workspace."), "{html}");
    assert!(!html.contains("Review checkout") && !html.contains("just paid"), "{html}");

    f.step(&id, "complete", None);
    assert_eq!(f.asked(&owner, &id).await, "ready");
    let (html, _) = f.status_page(&owner, &back).await;
    assert!(html.contains("Open workspace") && !html.contains("<script"), "{html}");

    // Their sign-in ended while they paid, or they paid on another device.
    let nobody = (String::new(), String::new());
    let signed_out = f.status_response(&nobody, &id, "text/html").await;
    let html = check_page(signed_out, StatusCode::UNAUTHORIZED, "same-origin").await;
    assert!(html.contains("Sign in to continue") && html.contains(r#"<a href="/">"#) && !html.contains("<script"));
}

#[tokio::test]
async fn a_start_lands_on_the_status_page_and_a_reservation_on_the_dashboard() {
    let f = Fixture::configured(None, Admission::Open).await;
    let owner = f.owner("alex");
    let reserved = f.press(&owner, "studio", ("solo", "1"), "").await;
    assert_eq!(reserved.status(), StatusCode::SEE_OTHER);
    assert_eq!(reserved.headers()[header::LOCATION], "/");
    let id = f.workspace_at("studio");
    let grant = f.grant("alex", 1, None);
    let started = f.press_comp(&owner, &id, &grant, "1").await;
    assert_eq!(started.status(), StatusCode::SEE_OTHER);
    let status = format!("/workspaces/{id}/status");
    assert_eq!(started.headers()[header::LOCATION], status);
    // While it is set up, the card's link goes there too.
    let refresh = format!(r#"<a href="{status}">Refresh status</a>"#);
    assert!(f.page(&owner, "/").await.contains(&refresh));
}

#[tokio::test]
async fn the_status_script_is_served() {
    let f = Fixture::new().await;
    let request = Request::get("/workspace-status.js").header(header::HOST, HOST).body(Body::empty()).unwrap();
    let script = f.app.clone().oneshot(request).await.unwrap();
    assert_eq!(script.status(), StatusCode::OK);
    assert_eq!(script.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
}
