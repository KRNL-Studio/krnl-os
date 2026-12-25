use super::*;
use crate::billing::comp::revoke;
use crate::db::Admission;

impl Fixture {
    pub(super) fn grant(&self, owner: &str, seats: u32, until: Option<i64>) -> String {
        let grant = Uuid::new_v4().to_string();
        self.conn(|c| {
            c.execute(
                "INSERT INTO comp_grants (id, email, plan, seats, created_at, ends_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    grant,
                    format!("{owner}@example.test"),
                    if seats == 1 { "solo" } else { "team" },
                    seats,
                    self.since - DAY,
                    until
                ],
            )
            .unwrap()
        });
        grant
    }

    pub(super) fn revoke(&self, grant: &str, at: i64) {
        self.state.db.with_connection(|c| revoke(c, grant, at)).unwrap();
    }

    pub(super) async fn page(&self, owner: &(String, String), path: &str) -> String {
        let request =
            Request::get(path).header(header::HOST, HOST).header(header::COOKIE, &owner.0).body(Body::empty()).unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        crate::tests::ui_tests::check_page(response, StatusCode::OK, "same-origin").await
    }

    pub(super) async fn review(&self, owner: &(String, String), id: &str) -> String {
        self.page(owner, &format!("/workspaces/{id}/checkout")).await
    }

    pub(super) async fn start_comp(&self, owner: &(String, String), id: &str, grant: &str, seats: &str) -> StatusCode {
        self.press_comp(owner, id, grant, seats).await.status()
    }

    pub(super) async fn press_comp(&self, owner: &(String, String), id: &str, grant: &str, seats: &str) -> Response {
        let (terms, privacy) = crate::ui::checkout_versions();
        self.post(
            owner,
            &format!("/workspaces/{id}/checkout"),
            ORIGIN,
            &[
                ("csrf_token", &owner.1),
                ("quantity", seats),
                ("trial_days", "0"),
                ("quote_id", grant),
                ("terms_version", &terms.to_string()),
                ("privacy_version", &privacy.to_string()),
            ],
        )
        .await
    }
}

#[tokio::test]
async fn only_the_verified_owner_with_a_live_matching_reservation_can_use_a_grant() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let other = f.owner("other");
    let grant = f.grant("owner", 3, None);
    let team = f.reserve("owner", "team", 3);
    let other_team = f.reserve("other", "team", 3);
    for (who, id, seats) in [
        (&owner, f.reserve("owner", "solo", 1), "1"),
        (&owner, f.reserve("owner", "team", 2), "2"),
        (&other, other_team, "3"),
    ] {
        assert!(f.review(who, &id).await.contains("Continue to payment"));
        assert_eq!(f.start_comp(who, &id, &grant, seats).await, StatusCode::CONFLICT);
    }
    assert_eq!(f.start_comp(&other, &team, &grant, "3").await, StatusCode::NOT_FOUND);
    let html = f.review(&owner, &team).await;
    assert!(html.contains("Team with 3 seats") && html.contains("Free with no end date."));
    assert!(html.contains("No card required") && !html.contains("Continue to payment"));
    assert_eq!(f.start_comp(&owner, &team, &grant, "2").await, StatusCode::CONFLICT);
    f.conn(|c| c.execute("UPDATE dashboard_sessions SET verified_email = NULL", []).unwrap());
    assert!(!f.review(&owner, &team).await.contains("Start free workspace"));
    assert_eq!(f.start_comp(&owner, &team, &grant, "3").await, StatusCode::FORBIDDEN);
    f.conn(|c| {
        c.execute("UPDATE dashboard_sessions SET verified_email = 'owner@example.test' WHERE account_id='owner'", [])
            .unwrap()
    });
    f.conn(|c| c.execute("UPDATE slug_reservations SET expires_at = ?1", [f.since]).unwrap());
    assert_eq!(f.start_comp(&owner, &team, &grant, "3").await, StatusCode::CONFLICT);
    assert_eq!(f.count("SELECT count(*) FROM comp_grants WHERE workspace_id IS NOT NULL"), 0);
    assert_eq!(f.fake.lock().unwrap().requests, 0);
}

/// With trials that start from the form, the owner of an unused grant must not be led into one.
#[tokio::test]
async fn an_unused_grant_is_offered_in_place_of_a_trial_with_no_card() {
    let mut f = Fixture::configured(None, Admission::Open).await;
    f.redeploy(Trials { open: true, max_open: 1, ..Trials::default() });
    let owner = f.owner("alex");
    assert!(f.page(&owner, "/").await.contains("Start free trial"));
    let grant = f.grant("alex", 3, None);
    let page = f.page(&owner, "/").await;
    assert!(page.contains("You have a free workspace waiting. Keep the plan at Team with 3 seats"), "{page}");
    assert!(page.contains(r#"value="team" checked"#) && page.contains(r#"value="3" required"#), "{page}");
    assert!(page.contains("Reserve workspace") && !page.contains("Start free trial"), "{page}");
    assert!(f.page(&f.owner("blair"), "/").await.contains("Start free trial"));

    // A page left open from before the grant still has the old button.
    assert_eq!(f.press(&owner, "studio", ("team", "3"), "trial").await.status(), StatusCode::CONFLICT);
    assert_eq!((f.rows("workspaces"), f.rows("open_trials"), f.rows("jobs")), (0, 0, 0));
    f.press(&owner, "studio", ("team", "3"), "").await;
    let id = f.workspace_at("studio");
    assert_eq!(f.start_comp(&owner, &id, &grant, "3").await, StatusCode::SEE_OTHER);

    // A used, revoked or finished grant is no longer waiting. The owner's trial is still theirs.
    f.revoke(&f.grant("alex", 1, None), f.since);
    f.grant("alex", 1, Some(f.since - 1));
    assert!(f.page(&owner, "/").await.contains("Start free trial"));
}

/// The form is folded away once someone has a workspace, but not while a free one waits for them.
#[tokio::test]
async fn a_waiting_grant_opens_the_form_and_is_the_first_thing_it_says() {
    let mut f = Fixture::configured(None, Admission::Open).await;
    f.redeploy(Trials { open: true, max_open: 1, ..Trials::default() });
    let owner = f.owner("alex");
    f.reserve("alex", "solo", 1);
    let page = f.page(&owner, "/").await;
    assert!(page.contains(r#"<details class="more"><summary>"#), "{page}");
    f.grant("alex", 1, None);
    let page = f.page(&owner, "/").await;
    assert!(page.contains(r#"<details class="more" open><summary>Reserve a workspace</summary>"#), "{page}");
    let says = page.find("You have a free workspace waiting. Keep the plan at Solo").expect("the page says so");
    assert!(says < page.find(r#"id="display-name""#).unwrap(), "{page}");
    assert_eq!(page.matches("You have a free workspace waiting").count(), 1);
}

#[tokio::test]
async fn a_revoked_or_expired_quote_cannot_start_a_workspace_or_fall_through_to_payment() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let id = f.reserve("owner", "solo", 1);
    f.grant("owner", 1, Some(f.since));
    let grant = f.grant("owner", 1, None);
    assert!(f.review(&owner, &id).await.contains(&grant));
    f.revoke(&grant, f.since);
    assert!(f.review(&owner, &id).await.contains("Continue to payment"));
    assert_eq!(f.start_comp(&owner, &id, &grant, "1").await, StatusCode::CONFLICT);
    assert_eq!(f.fake.lock().unwrap().requests, 0);
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    let late = f.grant("owner", 1, None);
    assert!(!f.review(&owner, &id).await.contains("Start free workspace"));
    assert_eq!(f.start_comp(&owner, &id, &late, "1").await, StatusCode::CONFLICT);
}

#[tokio::test]
async fn two_tabs_consume_once_and_only_the_displayed_policies_are_accepted() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let grant = f.grant("owner", 3, None);
    let first = f.reserve("owner", "team", 3);
    let second = f.reserve("owner", "team", 3);
    let (terms, privacy) = crate::ui::checkout_versions();
    for (t, p) in [(terms + 1, privacy), (terms, privacy + 1)] {
        let response = f
            .post(
                &owner,
                &format!("/workspaces/{first}/checkout"),
                ORIGIN,
                &[
                    ("csrf_token", &owner.1),
                    ("quantity", "3"),
                    ("trial_days", "0"),
                    ("quote_id", &grant),
                    ("terms_version", &t.to_string()),
                    ("privacy_version", &p.to_string()),
                ],
            )
            .await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
    }
    assert_eq!(f.checkout(&owner, &first, "3", "14").await, StatusCode::CONFLICT);
    let (a, b) = tokio::join!(f.start_comp(&owner, &first, &grant, "3"), f.start_comp(&owner, &second, &grant, "3"));
    let (winner, loser) = if a == StatusCode::SEE_OTHER { (&first, &second) } else { (&second, &first) };
    assert!([a, b].contains(&StatusCode::SEE_OTHER) && [a, b].contains(&StatusCode::CONFLICT));
    assert_eq!(f.start_comp(&owner, winner, &grant, "3").await, StatusCode::CONFLICT);
    assert!(f.review(&owner, loser).await.contains("Continue to payment"));
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action='provision'"), 1);
    assert_eq!(f.count("SELECT count(*) FROM slug_reservations"), 1);
    assert_eq!(f.count("SELECT count(*) FROM email_outbox"), 0);
    let accepted =
        f.conn(|c| {
            c.query_row(
        "SELECT terms_version, privacy_version FROM comp_grants WHERE workspace_id=?1 AND accepted_at IS NOT NULL",
        [winner], |row| Ok((row.get::<_,u32>(0)?, row.get::<_,u32>(1)?)),
    ).unwrap()
        });
    assert_eq!(accepted, (terms, privacy));
    assert_eq!(f.count("SELECT count(*) FROM audit WHERE event='billing.comp_started'"), 1);
    let dashboard = f.page(&owner, "/").await;
    assert!(dashboard.contains("Seats are fixed") && !dashboard.contains("Manage billing"));
    f.drain(f.since + 365 * DAY).await;
    assert_eq!(f.workspace(winner).0, "comp");
    assert_eq!(f.workspace(winner).1, "active");
    assert_eq!(f.fake.lock().unwrap().requests, 0);
    for table in [
        "checkout_attempts",
        "subscriptions",
        "billing_payments",
        "billing_customers",
        "billing_review",
        "owner_trials",
    ] {
        assert_eq!(f.count(&format!("SELECT count(*) FROM {table}")), 0, "{table}");
    }
}

#[tokio::test]
async fn comp_notice_is_sent_once_and_paid_reconciliation_leaves_the_comp_alone() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let id = f.reserve("owner", "solo", 1);
    let end = f.since + 90 * DAY;
    let grant = f.grant("owner", 1, Some(end));
    let date = crate::email::date(end).unwrap();
    let short = Timestamp::from_second(end).unwrap().strftime("%-d %B %Y, %H:%M UTC").to_string();
    let review = f.review(&owner, &id).await;
    assert!(review.contains(&format!("Free until {short}.")) && !review.contains(&date));
    assert_eq!(f.start_comp(&owner, &id, &grant, "1").await, StatusCode::SEE_OTHER);
    let before = f.workspace(&id);
    let (_, _, trial_end) = f.start_trial().await;
    f.drain(trial_end - DAY).await;
    assert_eq!(f.workspace(&id), before);
    assert_eq!(f.count("SELECT count(*) FROM billing_review"), 0);
    assert_eq!(f.count("SELECT count(*) FROM email_outbox WHERE kind='comp_ending'"), 1);
    let due = end - 7 * DAY;
    crate::email::tests::assert_no_delivery(&f.state.db, due - 1).await;
    let mail = crate::email::tests::send_one(&f.state.db, due).await;
    assert_eq!(mail["to"], json!(["owner@example.test"]));
    assert!(mail["text"].as_str().unwrap().contains(&date));
    assert!(!mail["text"].as_str().unwrap().contains("billing-portal"));
    f.drain(end - 1).await;
    assert_eq!(f.workspace(&id), before);
    f.drain(end).await;
    assert_eq!(f.workspace(&id).1, "suspended");
    assert_eq!(f.workspace(&id).4, Some(end + 30 * DAY));
    assert_eq!(f.count("SELECT count(*) FROM email_outbox WHERE kind='comp_ending'"), 1);
}

#[tokio::test]
async fn revoke_withdraws_the_reminder_and_a_later_subscription_survives_another_revoke() {
    let f = Fixture::new().await;
    let owner = f.owner("owner");
    let id = f.reserve("owner", "solo", 1);
    let grant = f.grant("owner", 1, Some(f.since + 90 * DAY));
    assert_eq!(f.start_comp(&owner, &id, &grant, "1").await, StatusCode::SEE_OTHER);
    f.revoke(&grant, f.since);
    assert_eq!(f.workspace(&id).1, "suspended");
    assert_eq!(f.count("SELECT count(*) FROM email_outbox WHERE kind='comp_ending' AND state='superseded'"), 1);
    assert!(f.page(&owner, "/").await.contains("Review checkout"));
    assert!(f.review(&owner, &id).await.contains("Continue to payment"));
    assert_eq!(f.checkout(&owner, &id, "1", "14").await, StatusCode::OK);
    f.activate(0, "sub_after", "cus_after", f.since);
    f.drain(f.since + 60).await;
    f.revoke(&grant, f.since + 120);
    assert_eq!(f.workspace(&id).0, "trialing");
    assert_eq!(f.workspace(&id).1, "active");
    assert_eq!(f.count("SELECT count(*) FROM owner_trials WHERE consumed=1"), 1);
}

/// Drive the dashboard at `address` in a browser with the verify skill.
pub(crate) async fn run_script(
    script: &'static str,
    flags: &'static [&'static str],
    address: std::net::SocketAddr,
    (name, value): (&'static str, String),
) {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap();
    let node = move || {
        std::process::Command::new("node")
            .current_dir(root)
            .args([".claude/skills/verify/atlas-verify.mjs", "run", script])
            .args(flags)
            .env("TEST_GATEWAY", address.to_string())
            .env(name, value)
            .status()
    };
    assert!(tokio::task::spawn_blocking(node).await.unwrap().unwrap().success());
}

#[tokio::test]
#[ignore = "Run with the verify skill and Playwright installed in hub"]
async fn comp_checkout_browser() {
    for phone in [false, true] {
        let f = Fixture::configured(None, crate::db::Admission::Open).await;
        let owner = f.owner("alex");
        let workspace = Uuid::new_v4().to_string();
        f.reserve_with_id("alex", "solo", 1, &workspace, "studio");
        assert_eq!(f.checkout(&owner, &workspace, "1", "14").await, StatusCode::OK);
        f.conn(|c| c.execute("UPDATE slug_reservations SET expires_at = ?1", [f.since]).unwrap());
        f.grant("alex", 4, Some((f.since / DAY + 90) * DAY + 12 * 3600 + 5 * 60 + 54));
        let server = Server::start(f.app.clone()).await;
        let flags: &'static [&'static str] = if phone { &["--phone"] } else { &[] };
        run_script("krnl/tools/cloud-comp.mjs", flags, server.address, ("TEST_OWNER", owner.0)).await;
        assert_eq!(f.workspace(&workspace).1, "reservation_expired");
        assert_eq!(f.count("SELECT count(*) FROM workspaces WHERE slug='studio' AND billing_state='comp'"), 1);
        assert_eq!(f.count("SELECT count(*) FROM owner_trials"), 0);
        assert_eq!(f.fake.lock().unwrap().requests, 1);
    }
}

#[test]
fn comp_dates_omit_seconds_and_keep_utc() {
    let at = "2027-03-21T12:05:54Z".parse::<Timestamp>().unwrap().as_second();
    assert_eq!(crate::billing::CompTerm(at).description(), "Free until 21 March 2027, 12:05 UTC.");
}
