//! Staying signed in, end to end: the dashboard, the gateway, a stand-in for WorkOS and a real core.
use super::*;

const DAY: i64 = 24 * 60 * 60;

impl Team {
    /// As if WorkOS had last been asked this long ago. The token it gave then ran out within minutes.
    fn asked(&self, ago: i64) {
        let conn = self.h.conn();
        conn.execute("UPDATE cloud_browsers SET checked=?", [now() - ago]).unwrap();
        conn.execute("UPDATE dashboard_sessions SET access_until=0", []).unwrap();
    }

    fn one(&self, sql: &str) -> i64 {
        self.h.conn().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn questions(&self) -> usize {
        self.h.workos.refreshes.load(Ordering::SeqCst)
    }

    async fn page(&self, path: &str, cookie: Option<&str>) -> (StatusCode, HeaderMap) {
        let mut request = bare(Method::GET, path, None, cookie, "");
        request.headers_mut().insert(header::ACCEPT, HeaderValue::from_static("text/html"));
        let response = self.gateway.send(request).await;
        (response.status(), response.headers().clone())
    }
}

/// The background question has been answered once this holds.
async fn soon(done: impl Fn() -> bool) {
    let wait = async {
        while !done() {
            tokio::task::yield_now().await;
        }
    };
    timeout(Duration::from_secs(20), wait).await.expect("WorkOS was asked in the background");
}

#[tokio::test]
async fn a_workspace_stays_open_for_as_long_as_workos_lets_its_person_in() {
    for team in [Team::start(None).await, Team::solo().await] {
        let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
        let cookie = team.open(ALICE, &dashboard).await;
        let asked = team.questions();
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);
        assert_eq!(team.questions(), asked, "WorkOS has only just answered");

        // Ten minutes later the page does not wait for the answer.
        team.asked(10 * 60);
        team.refresh(ALICE);
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);
        soon(|| team.one("SELECT checked FROM cloud_browsers") >= now() - 60).await;
        assert_eq!(team.questions(), asked + 1);

        // A day later it does, and the sign-in lasts from then.
        team.asked(DAY);
        team.h.conn().execute("UPDATE dashboard_sessions SET expires_at=?", [now() + 60]).unwrap();
        team.refresh(ALICE);
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);
        assert_eq!(team.questions(), asked + 2);
        assert!(team.one("SELECT expires_at FROM dashboard_sessions") > now() + 29 * DAY);

        // WorkOS away says nothing of the person.
        team.asked(DAY);
        team.h.workos.fail_next_refresh(RefreshFailure::Timeout);
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::SERVICE_UNAVAILABLE);
        team.refresh(ALICE);
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);

        // WorkOS ends the sign-in: the page is told, and the next one goes to sign in and comes back.
        team.asked(DAY);
        team.h.workos.revoke();
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(team.one("SELECT count(*) FROM cloud_browsers"), 0);
        assert_eq!(team.one("SELECT count(*) FROM dashboard_sessions"), 0);
        let (status, headers) = team.page("/w/one/issues?tab=all", Some(&cookie)).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(headers[header::LOCATION], "/auth/sign-in?return=%2Fw%2Fone%2Fissues%3Ftab%3Dall");
        let cleared = headers[header::SET_COOKIE].to_str().unwrap();
        assert!(cleared.starts_with("__Host-krnl_session=;") && cleared.contains("Max-Age=0"));
    }
}

#[tokio::test]
async fn a_refusal_heard_in_the_background_ends_the_session() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let cookie = team.open(ALICE, &dashboard).await;
    team.asked(10 * 60);
    team.h.workos.revoke();
    // The page has its answer first: a refusal closes whatever is still open.
    let thinking = team.h.workos.thinking.lock().await;
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);
    drop(thinking);
    soon(|| team.one("SELECT count(*) FROM cloud_browsers") == 0).await;
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_workspace_closes_with_the_sign_in_it_was_opened_from() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let cookie = team.open(ALICE, &dashboard).await;

    // Signing in again in the same browser is the same person: what is open stays open.
    let flow = team.h.flow("/login").await;
    let code = team.h.workos.code_for_profile(&flow, ALICE, profile(ALICE), |_| {});
    let mut callback = flow.callback(&code);
    callback.headers_mut().append(header::COOKIE, dashboard.parse().unwrap());
    let dashboard = issued_cookie(&team.h.request(callback).await, SESSION_COOKIE);
    assert_eq!(team.one("SELECT count(*) FROM dashboard_sessions"), 1);
    team.asked(DAY);
    team.refresh(ALICE);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);

    let page = team.h.dashboard(&dashboard).await;
    let out = team.h.request(form_request("/logout", &dashboard, ORIGIN, Some(csrf(&page)), &[])).await;
    assert_eq!(out.status(), StatusCode::OK);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn signing_in_comes_back_to_the_page_that_was_asked_for() {
    let team = Team::start(None).await;
    let open = format!("/workspaces/{WS}/open");
    let wanted = format!("{open}?to=%2Fw%2Fone%2Fissues%3Ftab%3Dall");
    for (asked, to) in [
        ("/auth/sign-in?return=%2Fw%2Fone%2Fissues%3Ftab%3Dall", &wanted),
        ("/signin?return=%2Fw%2Fone%2Fissues%3Ftab%3Dall", &wanted),
        ("/auth/sign-in", &open),
        ("/auth/sign-in?return=https%3A%2F%2Foutside.test%2F", &open),
    ] {
        // A session that has ended is no reason to refuse.
        for cookie in [None, Some("__Host-krnl_session=ended")] {
            let (status, headers) = team.page(asked, cookie).await;
            assert_eq!(status, StatusCode::SEE_OTHER, "{asked}");
            assert_eq!(headers[header::LOCATION], format!("{ORIGIN}{to}"), "{asked}");
        }
    }

    // A browser the workspace does not know goes there by itself from a page that needs a person.
    let (status, headers) = team.page("/w/one/issues?tab=all", None).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/auth/sign-in?return=%2Fw%2Fone%2Fissues%3Ftab%3Dall");
    assert_ne!(team.page("/", None).await.0, StatusCode::SEE_OTHER);

    // Nobody is signed in to KRNL Cloud either: that comes first, then the same address.
    let asked = team.h.request(get_request(&wanted, None)).await;
    assert_eq!(asked.status(), StatusCode::SEE_OTHER);
    let flow = Harness::read_flow(&asked, asked.headers()[header::LOCATION].to_str().unwrap(), false);
    let code = team.h.workos.code_for_profile(&flow, ALICE, profile(ALICE), |_| {});
    let back = team.h.request(flow.callback(&code)).await;
    assert_eq!(back.headers()[header::LOCATION], wanted);
    let dashboard = issued_cookie(&back, SESSION_COOKIE);
    assert_eq!(team.h.request(get_request(&wanted, Some(&dashboard))).await.status(), StatusCode::OK);
}

/// The same person in a real browser, on a desktop and a phone.
#[tokio::test]
#[ignore = "Run with the verify skill and a built hub/dist-desktop"]
async fn staying_browser() {
    for flags in [&[][..], &["--phone"]] {
        let team = Team::with_admission(Some(repository().join("hub/dist-desktop")), Admission::Open).await;
        team.walk("krnl/tools/cloud-staying.mjs", flags).await;
    }
}
