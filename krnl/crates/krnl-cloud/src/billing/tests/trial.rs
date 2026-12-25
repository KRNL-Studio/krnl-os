use super::*;
use crate::billing::trial::{self, TrialOffer};
use crate::db::{self, Admission, ControlDb, InviteSource, NewWorkspace, Plan, Reservation};
use crate::email::tests::{assert_no_delivery, send_one};
use crate::tests::ui_tests::{check_copy, check_page};

const TRIAL: i64 = 14 * DAY;

fn open(max_open: i64, max_per_day: i64) -> Trials {
    Trials { open: true, max_open, max_per_day, ..Trials::default() }
}

fn refused(result: Reservation) -> TrialOffer {
    match result {
        Reservation::TrialRefused(offer) => offer,
        Reservation::Created(workspace) => panic!("{} started a trial", workspace.id),
        _ => panic!("unexpected reservation result"),
    }
}

fn created(result: Reservation) -> String {
    match result {
        Reservation::Created(workspace) => workspace.id,
        Reservation::TrialRefused(offer) => panic!("the trial was refused: {offer:?}"),
        _ => panic!("unexpected reservation result"),
    }
}

impl Fixture {
    async fn with_trials(trials: Trials) -> Self {
        let mut fixture = Self::configured(None, Admission::Open).await;
        fixture.redeploy(trials);
        fixture
    }

    /// Another process on the same database.
    fn handle(&self) -> ControlDb {
        ControlDb::open(&self.dir.path().join("billing.db"), &[0x12; 32]).unwrap()
    }

    fn start(&self, trials: Trials) -> trial::Start {
        let environment = self.state.billing.as_ref().unwrap().environment;
        trial::Start { seat: false, trials, environment, versions: crate::ui::checkout_versions() }
    }

    /// Turn a held address into a running trial, as the form does.
    pub(super) fn begin_trial(&self, owner: &str, id: &str, at: i64) {
        let start = self.start(open(1, 1));
        self.state
            .db
            .with_connection(|conn| {
                let tx = conn.transaction()?;
                trial::begin(&tx, &start, owner, &format!("{owner}@example.test"), id, at)?;
                Ok(tx.commit()?)
            })
            .unwrap();
    }

    /// Someone whose session outlives every pinned time in these tests.
    fn person(&self, name: &str, email: &str) -> (String, String) {
        let owner = self.owner_with_email(name, Some(email));
        self.conn(|c| {
            c.execute("UPDATE dashboard_sessions SET expires_at = ?1, access_until = ?1", [self.since + 400 * DAY])
                .unwrap()
        });
        owner
    }

    fn try_start(&self, db: &ControlDb, who: &(String, String), slug: &str, trials: Trials, at: i64) -> Reservation {
        let token = who.0.split_once('=').unwrap().1;
        let digest = crate::keyed_hash(&self.state.session_key, token.as_bytes());
        let new = NewWorkspace { display_name: "Studio".into(), slug: slug.into(), plan: Plan::Solo, seats: 1 };
        let start = Some(self.start(trials));
        db.with_connection(|conn| {
            db::reserve_workspace(conn, digest, InviteSource::Session, Admission::Open, new, start, || at)
        })
        .unwrap()
    }

    /// Press one of the buttons under the form.
    pub(super) async fn press(
        &self,
        owner: &(String, String),
        slug: &str,
        plan: (&str, &str),
        button: &str,
    ) -> Response {
        self.press_after(owner, slug, plan, button, crate::ui::checkout_versions()).await
    }

    async fn press_after(
        &self,
        owner: &(String, String),
        slug: &str,
        plan: (&str, &str),
        button: &str,
        versions: (u32, u32),
    ) -> Response {
        let (terms, privacy) = (versions.0.to_string(), versions.1.to_string());
        let mut fields = vec![
            ("csrf_token", owner.1.as_str()),
            ("display_name", "Studio"),
            ("slug", slug),
            ("plan", plan.0),
            ("seats", plan.1),
            ("terms_version", &terms),
            ("privacy_version", &privacy),
        ];
        if !button.is_empty() {
            fields.push(("start", button));
        }
        self.post(owner, "/workspaces", ORIGIN, &fields).await
    }

    pub(super) fn workspace_at(&self, slug: &str) -> String {
        self.conn(|c| {
            c.query_row(
                "SELECT id FROM workspaces WHERE slug = ?1 UNION SELECT workspace_id FROM slug_reservations WHERE slug = ?1",
                [slug],
                |r| r.get(0),
            )
            .unwrap()
        })
    }

    pub(super) fn rows(&self, table: &str) -> i64 {
        self.count(&format!("SELECT count(*) FROM {table}"))
    }

    fn provider_requests(&self) -> usize {
        self.fake.lock().unwrap().requests
    }
}

async fn html(response: Response, status: StatusCode) -> String {
    let html = check_page(response, status, "same-origin").await;
    check_copy(&html, "/");
    html
}

const SOLO: (&str, &str) = ("solo", "1");

#[tokio::test]
async fn one_press_opens_the_workspace_with_no_card_and_a_second_press_finds_it() {
    let f = Fixture::with_trials(open(3, 2)).await;
    let owner = f.owner("alex");
    let page = f.page(&owner, "/").await;
    for text in ["Start your free trial", "Free for 14 days, no card needed.", "Start free trial", "Start with a plan"]
    {
        assert!(page.contains(text), "{text}");
    }
    assert!(!page.contains("card is required") && !page.contains("Reserve workspace"));

    for _ in 0..2 {
        let response = f.press(&owner, "studio", SOLO, "trial").await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        let status = format!("/workspaces/{}/status", f.workspace_at("studio"));
        assert_eq!(response.headers()[header::LOCATION], status);
        for table in ["workspaces", "open_trials", "jobs", "email_outbox"] {
            assert_eq!(f.rows(table), 1, "{table}");
        }
    }
    let id = f.workspace_at("studio");
    let started = f.count("SELECT started_at FROM open_trials");
    assert_eq!(
        f.workspace(&id),
        ("open_trial".into(), "active".into(), "unprovisioned".into(), Some(started + TRIAL), None)
    );
    let versions = crate::ui::checkout_versions();
    assert_eq!(f.count("SELECT terms_version FROM open_trials"), i64::from(versions.0));
    assert_eq!(f.count("SELECT privacy_version FROM open_trials"), i64::from(versions.1));
    assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 1);
    assert_eq!(f.count("SELECT count(*) FROM audit WHERE event = 'billing.trial_started' AND actor_id = 'alex'"), 1);
    for table in ["checkout_attempts", "owner_trials", "subscriptions"] {
        assert_eq!(f.rows(table), 0, "{table}");
    }
    assert_eq!(f.provider_requests(), 0);

    let page = f.page(&owner, "/").await;
    let ends = crate::ui::when(started + TRIAL);
    for text in [&format!("Free trial until {ends}."), "Choose a plan", "Wait while we set it up"] {
        assert!(page.contains(text), "{text}");
    }
    assert!(page.contains("You have had your free trial. A new workspace starts with a plan."));
    assert!(!page.contains("Start free trial") && !page.contains("Review checkout"));
    let status = f.status_response(&owner, &id, "text/html").await;
    assert!(html(status, StatusCode::OK).await.contains(&ends));
}

#[tokio::test]
async fn an_app_can_start_a_trial_and_ask_again() {
    let f = Fixture::with_trials(open(3, 2)).await;
    let owner = f.owner("alex");
    let (terms, privacy) = crate::ui::checkout_versions();
    let body = json!({"display_name": "Studio", "slug": "studio", "plan": "team", "seats": 5, "start": "trial",
        "terms_version": terms, "privacy_version": privacy});
    let send = || async {
        let request = Request::post("/workspaces")
            .header(header::HOST, HOST)
            .header(header::ORIGIN, ORIGIN)
            .header(header::COOKIE, &owner.0)
            .header("x-csrf-token", &owner.1)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = f.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let body = to_bytes(response.into_body(), 16 * 1024).await.unwrap();
        serde_json::from_slice::<Value>(&body).unwrap()["id"].as_str().unwrap().to_owned()
    };
    assert_eq!(send().await, send().await);
    assert_eq!(f.rows("workspaces"), 1);
}

#[tokio::test]
async fn an_invited_owner_who_presses_twice_gets_one_workspace() {
    let mut f = Fixture::new().await;
    f.redeploy(open(3, 2));
    let owner = f.owner("alex");
    assert_eq!(f.press(&owner, "studio", SOLO, "trial").await.status(), StatusCode::FORBIDDEN);
    let invite = crate::invites::digest(&crate::random_token()).unwrap();
    f.conn(|c| {
        c.execute(
            "INSERT INTO workspace_invites (id, digest, email, created_at, expires_at)
             VALUES ('invite', ?1, 'alex@example.test', ?2, ?3)",
            params![invite, f.since, f.since + DAY],
        )
        .unwrap();
        c.execute("UPDATE dashboard_sessions SET invite_digest = ?1", [invite]).unwrap();
    });
    for _ in 0..2 {
        assert_eq!(f.press(&owner, "studio", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);
        assert_eq!(f.rows("open_trials"), 1);
    }
    assert_eq!(f.count("SELECT count(*) FROM workspace_invites WHERE used_at IS NOT NULL"), 1);
    // The invite is spent, so another address is refused.
    assert_eq!(f.press(&owner, "second", SOLO, "trial").await.status(), StatusCode::FORBIDDEN);
    assert_eq!(f.rows("workspaces"), 1);
}

#[tokio::test]
async fn a_start_that_cannot_finish_leaves_nothing_behind() {
    let f = Fixture::with_trials(open(3, 2)).await;
    let owner = f.owner("alex");
    let other = f.owner("other");
    assert_eq!(f.press(&other, "taken", SOLO, "plan").await.status(), StatusCode::SEE_OTHER);
    let untouched = |f: &Fixture| {
        assert_eq!((f.rows("workspaces"), f.rows("slug_reservations")), (1, 1));
        assert_eq!((f.rows("open_trials"), f.rows("jobs"), f.rows("email_outbox")), (0, 0, 0));
    };
    let retry = html(f.press(&owner, "taken", ("team", "4"), "trial").await, StatusCode::CONFLICT).await;
    assert!(
        retry.contains("That address is taken") && retry.contains("Start free trial") && retry.contains(r#"value="4""#)
    );
    untouched(&f);
    let (terms, privacy) = crate::ui::checkout_versions();
    let stale = f.press_after(&owner, "studio", SOLO, "trial", (terms + 1, privacy)).await;
    assert!(html(stale, StatusCode::CONFLICT).await.contains("have changed"));
    untouched(&f);
    // The last write of the start fails.
    f.conn(|c| {
        c.execute_batch(
            "CREATE TRIGGER fail BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
        )
        .unwrap()
    });
    assert!(f.press(&owner, "studio", SOLO, "trial").await.status().is_server_error());
    untouched(&f);
    f.conn(|c| c.execute_batch("DROP TRIGGER fail;").unwrap());
    assert_eq!(f.press(&owner, "studio", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);
    assert_eq!(f.rows("open_trials"), 1);
}

/// Every one of `people` presses at the same moment, each from another process.
fn race(f: &Fixture, people: &[((String, String), String)], trials: Trials) -> Vec<Reservation> {
    let barrier = std::sync::Barrier::new(people.len());
    let handles: Vec<_> = people.iter().map(|_| f.handle()).collect();
    std::thread::scope(|scope| {
        let threads: Vec<_> = people
            .iter()
            .zip(&handles)
            .map(|((who, slug), db)| {
                let barrier = &barrier;
                scope.spawn(move || {
                    barrier.wait();
                    f.try_start(db, who, slug, trials, f.since)
                })
            })
            .collect();
        threads.into_iter().map(|thread| thread.join().unwrap()).collect()
    })
}

#[tokio::test]
async fn many_tabs_at_once_give_one_workspace_and_one_claim() {
    let f = Fixture::with_trials(open(100, 100)).await;
    let alex = f.person("alex", "alex@example.test");
    let same: Vec<_> = (0..8).map(|_| (alex.clone(), "studio".to_owned())).collect();
    let ids: std::collections::HashSet<_> = race(&f, &same, open(100, 100)).into_iter().map(created).collect();
    assert_eq!(ids.len(), 1);
    assert_eq!((f.rows("workspaces"), f.rows("open_trials"), f.rows("jobs")), (1, 1, 1));

    let sam = f.person("sam", "sam@example.test");
    let other: Vec<_> = (0..8).map(|n| (sam.clone(), format!("studio-{n}"))).collect();
    let (started, late): (Vec<_>, Vec<_>) =
        race(&f, &other, open(100, 100)).into_iter().partition(|r| matches!(r, Reservation::Created(_)));
    assert_eq!(started.len(), 1);
    assert!(late.into_iter().all(|result| refused(result) == TrialOffer::Used));
    assert_eq!((f.rows("workspaces"), f.rows("open_trials"), f.rows("jobs")), (2, 2, 2));
}

#[tokio::test]
async fn both_limits_hold_when_many_start_at_once() {
    for (trials, places) in [(open(3, 100), 3), (open(100, 2), 2)] {
        let f = Fixture::with_trials(trials).await;
        let people: Vec<_> = (0..8)
            .map(|n| (f.person(&format!("p{n}"), &format!("p{n}@example.test")), format!("studio-{n}")))
            .collect();
        let (started, late): (Vec<_>, Vec<_>) =
            race(&f, &people, trials).into_iter().partition(|r| matches!(r, Reservation::Created(_)));
        assert_eq!(started.len(), places);
        let opens = if trials.max_open == 3 { f.since + TRIAL } else { (f.since / DAY + 1) * DAY };
        for result in late {
            assert_eq!(refused(result), TrialOffer::Full(Some(opens)));
        }
        let places = i64::try_from(places).unwrap();
        assert_eq!((f.rows("workspaces"), f.rows("open_trials"), f.rows("jobs")), (places, places, places));
        assert_eq!(
            f.conn(|c| trial::counts(c, f.since).unwrap()),
            trial::Counts { open: places, started_today: places }
        );
    }
}

#[tokio::test]
async fn the_daily_limit_turns_at_midnight_utc() {
    let f = Fixture::with_trials(open(100, 1)).await;
    let trials = f.state.trials;
    let [a, b, c] = ["a", "b", "c"].map(|name| f.person(name, &format!("{name}@example.test")));
    let midnight = (f.since / DAY + 1) * DAY;
    assert!(crate::ui::when(midnight).ends_with(", 00:00 UTC"));
    let db = &f.state.db;
    created(f.try_start(db, &a, "a-studio", trials, midnight - 1));
    assert_eq!(refused(f.try_start(db, &b, "b-studio", trials, midnight - 1)), TrialOffer::Full(Some(midnight)));
    created(f.try_start(db, &b, "b-studio", trials, midnight));
    let last = midnight + DAY - 1;
    assert_eq!(refused(f.try_start(db, &c, "c-studio", trials, last)), TrialOffer::Full(Some(midnight + DAY)));
    created(f.try_start(db, &c, "c-studio", trials, last + 1));
}

#[tokio::test]
async fn a_place_opens_when_a_trial_ends_and_the_page_names_the_right_time() {
    let f = Fixture::with_trials(open(1, 100)).await;
    let [a, b, c, d] = ["a", "b", "c", "d"].map(|name| f.person(name, &format!("{name}@example.test")));
    let db = &f.state.db;
    let at = |days: i64| f.since + days * DAY;
    created(f.try_start(db, &a, "a-studio", open(3, 100), at(0)));
    created(f.try_start(db, &b, "b-studio", open(3, 100), at(1)));
    created(f.try_start(db, &c, "c-studio", open(3, 100), at(2)));
    let full = |trials, at| refused(f.try_start(db, &d, "d-studio", trials, at));
    assert_eq!(full(open(3, 100), at(3)), TrialOffer::Full(Some(at(14))));
    // With a lower limit all but one must end first.
    assert_eq!(full(open(1, 100), at(3)), TrialOffer::Full(Some(at(16))));
    // Both limits stand in the way, and the later of the two times counts.
    let tomorrow = (at(2) / DAY + 1) * DAY;
    assert_eq!(full(open(3, 1), at(2)), TrialOffer::Full(Some(at(14))));
    assert_eq!(full(open(100, 1), at(2)), TrialOffer::Full(Some(tomorrow)));
    // Nothing is due to open.
    for trials in [open(0, 100), open(100, 0), open(0, 0)] {
        assert_eq!(full(trials, at(3)), TrialOffer::Full(None));
    }
    assert_eq!(full(open(3, 100), at(14) - 1), TrialOffer::Full(Some(at(14))));
    // The worker has not closed the first one yet.
    created(f.try_start(db, &d, "d-studio", open(3, 100), at(14)));
}

#[tokio::test]
async fn at_capacity_the_page_says_when_and_a_plan_can_still_start_today() {
    let f = Fixture::with_trials(open(1, 100)).await;
    let first = f.owner("first");
    assert_eq!(f.press(&first, "first", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);
    // A time between two minutes is rounded up, never down.
    let opens = (f.since / 60 + 9000) * 60;
    f.conn(|c| c.execute("UPDATE workspaces SET billing_access_until = ?1", [opens - 59]).unwrap());
    let owner = f.owner("alex");
    let says = format!(
        "All free trials are taken right now. The next one opens on {}. You can start with a plan now.",
        crate::ui::when(opens)
    );
    let page = f.page(&owner, "/").await;
    assert!(page.contains(&says) && page.contains("Reserve workspace"));
    assert!(!page.contains("Start free trial") && !page.contains("no card needed"));
    // The page was open since before the last place went.
    let late = html(f.press(&owner, "studio", ("team", "4"), "trial").await, StatusCode::CONFLICT).await;
    assert!(late.contains(&says) && late.contains(r#"value="studio""#) && late.contains(r#"value="4""#));
    assert_eq!((f.rows("workspaces"), f.rows("open_trials")), (1, 1));

    assert_eq!(f.press(&owner, "studio", ("team", "4"), "").await.status(), StatusCode::SEE_OTHER);
    let id = f.workspace_at("studio");
    let review = f.review(&owner, &id).await;
    assert!(review.contains("If you complete checkout today, your estimated first charge is"));
    assert!(!review.contains("free trial") && !review.contains("-day trial"), "{review}");
    assert_eq!(f.checkout(&owner, &id, "4", "0").await, StatusCode::OK);
    assert_eq!(f.fake.lock().unwrap().checkouts[0]["subscription_data"]["trial_period_days"], 0);
    // They can still have their trial another time.
    assert_eq!((f.rows("open_trials"), f.rows("owner_trials")), (1, 0));
}

#[tokio::test]
async fn no_time_is_promised_when_new_trials_are_off() {
    let f = Fixture::with_trials(open(0, 0)).await;
    let page = f.page(&f.owner("alex"), "/").await;
    assert!(page.contains("We are not starting new free trials right now. You can start with a plan now."));
}

#[tokio::test]
async fn the_front_page_follows_the_switch() {
    let mut f = Fixture::configured(None, Admission::Open).await;
    for (trials, says, never) in [
        (Trials::default(), "You need a card to start.", "No card is required"),
        (open(3, 2), "No card is required. The workspace", "a card to start"),
        (Trials::default(), "We check eligibility at checkout.", "No card is required"),
    ] {
        f.redeploy(trials);
        let request = Request::get("/").header(header::HOST, "krnlcloud.test").body(Body::empty()).unwrap();
        let page = html(f.app.clone().oneshot(request).await.unwrap(), StatusCode::OK).await;
        assert!(page.contains(says) && !page.contains(never), "{page}");
        assert!(page.contains("14-day free trial"));
    }
}

#[tokio::test]
async fn the_card_says_what_happens_next_as_the_end_comes_near() {
    let f = Fixture::with_trials(open(1, 1)).await;
    f.owner("alex");
    let id = f.reserve("alex", "solo", 1);
    f.begin_trial("alex", &id, f.since);
    let end = f.since + TRIAL;
    let card = |at: i64| {
        let owned = f.conn(|c| db::workspaces(c, "alex", None, at).unwrap());
        crate::ui::cards(&f.state, &owned, "", at)
    };
    let date = crate::ui::when(end);
    for at in [f.since, end - 3 * DAY - 1] {
        assert!(
            card(at).contains(&format!("Free trial until {date}. The workspace then pauses until you choose a plan."))
        );
    }
    for at in [end - 3 * DAY, end - 1] {
        let card = card(at);
        assert!(card.contains(&format!("<strong>Your free trial ends on {date}.</strong>")), "{card}");
        assert!(card.contains("we keep your data for 30 days after it closes") && card.contains("Choose a plan"));
    }
    // The worker closes it a moment later. The page does not wait.
    let ended = card(end);
    assert!(ended.contains("Your free trial has ended and this workspace is paused."), "{ended}");
    assert!(ended.contains("We are closing it now") && ended.contains("Choose a plan"), "{ended}");
}

#[tokio::test]
async fn a_plan_chosen_in_the_trial_is_first_charged_when_the_trial_would_have_ended() {
    let f = Fixture::with_trials(open(1, 100)).await;
    let owner = f.owner("alex");
    assert_eq!(f.press(&owner, "studio", ("team", "5"), "trial").await.status(), StatusCode::SEE_OTHER);
    let id = f.workspace_at("studio");
    let page = f.page(&owner, "/").await;
    assert!(page.contains("The trial has 3 seats. With a plan you have 5.") && page.contains("3 seats"));
    // Four days and an hour are left. The charge waits for five, so the trial is never cut short.
    let end = f.since + 4 * DAY + 3600;
    f.conn(|c| {
        c.execute("UPDATE workspaces SET billing_access_until = ?1", [end]).unwrap();
        c.execute("UPDATE email_outbox SET expires_at = ?1", [end]).unwrap();
    });
    let review = f.review(&owner, &id).await;
    assert!(review.contains("You keep the free days you have left."), "{review}");
    assert!(review.contains("your first charge is due on") && review.contains("$125"));
    assert!(!review.contains("14-day"));
    assert_eq!(f.checkout(&owner, &id, "5", "14").await, StatusCode::CONFLICT);
    assert_eq!(f.checkout(&owner, &id, "5", "5").await, StatusCode::OK);
    assert_eq!(f.fake.lock().unwrap().checkouts[0]["subscription_data"]["trial_period_days"], 5);
    assert_eq!(f.workspace(&id).0, "open_trial", "an open checkout changes nothing");

    let charge = f.activate(0, "sub_alex", "cus_alex", f.since);
    assert_eq!(charge, f.since + 5 * DAY);
    f.drain(f.since + 60).await;
    assert_eq!(f.workspace(&id), ("trialing".into(), "active".into(), "unprovisioned".into(), Some(charge), None));
    assert_eq!(f.rows("owner_trials"), 0);
    assert_eq!(
        f.count("SELECT count(*) FROM email_outbox WHERE kind = 'open_trial_ending' AND state = 'superseded'"),
        1
    );
    let page = f.page(&owner, "/").await;
    assert!(page.contains("Manage billing") && page.contains("5 seats"));
    assert!(!page.contains("Free trial until") && !page.contains("Choose a plan"));
    // The place is free for someone else.
    assert_eq!(f.press(&f.owner("sam"), "sams", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);

    f.drain(end).await;
    assert_eq!(f.workspace(&id).1, "active", "the old end of the trial closes nothing");
    let paid_through = f.renewal("sub_alex", "pay_first", charge, "succeeded");
    f.drain(charge).await;
    assert_eq!(f.workspace(&id).0, "paid");
    assert_eq!(f.workspace(&id).3, Some(paid_through));
    assert_eq!(f.count("SELECT count(*) FROM email_outbox WHERE kind = 'suspended'"), 0);
}

#[tokio::test]
async fn a_checkout_left_open_across_the_end_still_opens_the_workspace_again() {
    let f = Fixture::with_trials(open(1, 1)).await;
    let owner = f.owner("alex");
    let id = f.reserve("alex", "solo", 1);
    // A Dodo checkout stays open for a day. The trial ends an hour into it.
    let end = f.since + 3600;
    f.begin_trial("alex", &id, end - TRIAL);
    assert_eq!(f.checkout(&owner, &id, "1", "1").await, StatusCode::OK);
    f.drain(end).await;
    assert_eq!(
        f.workspace(&id),
        ("open_trial_ended".into(), "suspended".into(), "unprovisioned".into(), Some(end), Some(end + 30 * DAY))
    );
    let charge = f.activate(0, "sub_alex", "cus_alex", end + 60);
    let paid = json!({"subscription_id": "sub_alex"});
    assert_eq!(f.event("msg_paid", "subscription.active", end + 60, paid).await, StatusCode::NO_CONTENT);
    f.drain(end + 120).await;
    assert_eq!(f.workspace(&id), ("trialing".into(), "active".into(), "unprovisioned".into(), Some(charge), None));
    assert_eq!(f.rows("owner_trials"), 0);
}

#[tokio::test]
async fn a_declined_card_changes_nothing_and_they_can_try_again() {
    // The same person, a day into the trial and an hour after it has ended.
    for (started, days) in [(-DAY, "13"), (-TRIAL - 3600, "0")] {
        let f = Fixture::with_trials(open(1, 1)).await;
        let owner = f.owner("alex");
        let id = f.reserve("alex", "solo", 1);
        f.begin_trial("alex", &id, f.since + started);
        f.drain(f.since).await;
        let emails = || {
            f.conn(|c| {
                let mut rows = c.prepare("SELECT kind, state, expires_at FROM email_outbox ORDER BY rowid").unwrap();
                rows.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .unwrap()
                    .collect::<Result<Vec<(String, String, i64)>, _>>()
                    .unwrap()
            })
        };
        let before = (f.workspace(&id), emails());
        assert_eq!(f.checkout(&owner, &id, "1", days).await, StatusCode::OK);
        f.activate(0, "sub_declined", "cus_alex", f.since);
        {
            let mut fake = f.fake.lock().unwrap();
            let sub = fake.subscriptions.get_mut("sub_declined").unwrap();
            sub["status"] = json!("failed");
            sub["payment_method_id"] = Value::Null;
            fake.payments.get_mut("pay_initial_0").unwrap()["status"] = json!("failed");
        }
        let failed = json!({"subscription_id": "sub_declined"});
        assert_eq!(f.event("msg_failed", "subscription.failed", f.since, failed).await, StatusCode::NO_CONTENT);
        f.drain(f.last_delivery()).await;
        assert_eq!(f.count("SELECT count(*) FROM checkout_attempts WHERE state = 'closed'"), 1);
        assert_eq!((f.workspace(&id), emails()), before);

        assert_eq!(f.checkout(&owner, &id, "1", days).await, StatusCode::OK);
        f.activate(1, "sub_alex", "cus_alex", f.since);
        f.event("msg_paid", "subscription.active", f.since, json!({"subscription_id": "sub_alex"})).await;
        f.drain(f.last_delivery()).await;
        assert_eq!(f.workspace(&id).0, if days == "0" { "paid" } else { "trialing" });
        assert_eq!(f.workspace(&id).1, "active");
    }
}

#[tokio::test]
async fn the_trial_closes_at_its_last_second_and_a_plan_is_then_charged_today() {
    let f = Fixture::with_trials(open(1, 1)).await;
    let owner = f.owner("alex");
    let id = f.reserve("alex", "solo", 1);
    f.begin_trial("alex", &id, f.since - TRIAL);
    let end = f.since;
    f.drain(end - 1).await;
    assert_eq!(f.workspace(&id).1, "active");
    f.drain(end).await;
    let kept_until = end + 30 * DAY;
    assert_eq!(
        f.workspace(&id),
        ("open_trial_ended".into(), "suspended".into(), "unprovisioned".into(), Some(end), Some(kept_until))
    );

    let page = f.page(&owner, "/").await;
    for text in [
        "Paused",
        "Your free trial has ended and this workspace is paused.",
        &format!(
            "Nothing is deleted yet. Choose a plan by {} to open it again as it was.",
            crate::ui::when(kept_until)
        ),
        &format!(r#"<a href="/workspaces/{id}/checkout">Choose a plan</a>"#),
        "You have had your free trial.",
    ] {
        assert!(page.contains(text), "{text}");
    }
    assert!(!page.contains("Suspended"));
    let review = f.review(&owner, &id).await;
    assert!(review.contains("If you complete checkout today, your estimated first charge is"), "{review}");
    assert_eq!(f.checkout(&owner, &id, "1", "0").await, StatusCode::OK);
    assert_eq!(f.fake.lock().unwrap().checkouts[0]["subscription_data"]["trial_period_days"], 0);
    let paid_through = f.activate(0, "sub_alex", "cus_alex", end + 60);
    f.drain(end + 120).await;
    assert_eq!(f.workspace(&id), ("paid".into(), "active".into(), "unprovisioned".into(), Some(paid_through), None));
}

#[tokio::test]
async fn one_email_warns_three_days_before_and_one_says_it_is_paused() {
    let f = Fixture::with_trials(open(1, 1)).await;
    f.owner("alex");
    let id = f.reserve("alex", "solo", 1);
    f.begin_trial("alex", &id, f.since);
    let end = f.since + TRIAL;
    let warn = end - 3 * DAY;
    let db = &f.state.db;
    f.drain(warn - 1).await;
    assert_no_delivery(db, warn - 1).await;
    f.drain(warn).await;
    let mail = send_one(db, warn).await;
    assert_eq!(mail["to"], json!(["alex@example.test"]));
    assert_eq!(mail["subject"], "Your KRNL Cloud trial ends soon");
    let text = mail["text"].as_str().unwrap();
    assert!(text.contains(&crate::email::date(end).unwrap()) && text.contains("The workspace pauses then"));
    assert_eq!(text.matches("https://").count(), 1, "{text}");
    f.drain(end - 1).await;
    assert_no_delivery(db, end - 1).await;
    f.drain(end).await;
    let mail = send_one(db, end).await;
    assert_eq!(mail["subject"], "Your KRNL Cloud trial has ended");
    let text = mail["text"].as_str().unwrap();
    assert!(text.contains("Nothing is deleted yet"));
    assert!(text.contains(&format!("We keep your data until {}.", crate::email::date(end + 30 * DAY).unwrap())));
    assert_eq!(text.matches("https://").count(), 1, "{text}");
    f.drain(end + DAY).await;
    assert_no_delivery(db, end + DAY).await;
    assert_eq!(f.rows("email_outbox"), 2);
}

#[tokio::test]
async fn choosing_a_plan_withdraws_an_email_that_is_waiting() {
    let f = Fixture::with_trials(open(1, 1)).await;
    let owner = f.owner("alex");
    let id = f.reserve("alex", "solo", 1);
    f.begin_trial("alex", &id, f.since - 11 * DAY);
    assert_eq!(f.checkout(&owner, &id, "1", "3").await, StatusCode::OK);
    f.activate(0, "sub_alex", "cus_alex", f.since);
    f.drain(f.since + 60).await;
    assert_eq!(f.workspace(&id).0, "trialing");
    // The one email left is about the first charge.
    let mail = send_one(&f.state.db, f.since + 60).await;
    assert!(mail["text"].as_str().unwrap().contains("US$19.00"), "{mail}");
}

#[tokio::test]
async fn a_trial_of_each_kind_runs_to_its_own_end_in_both_positions_of_the_switch() {
    for last in [open(3, 2), Trials::default()] {
        let mut f = Fixture::configured(None, Admission::Open).await;
        let new = f.owner("new");
        let page = f.page(&new, "/").await;
        assert!(page.contains("Reserve workspace") && page.contains("A card is required."));
        assert!(!page.contains("Start free trial") && !page.contains("no card"));
        let (card, alice, first_charge) = f.start_trial().await;

        f.redeploy(open(3, 2));
        let bob = f.owner("bob");
        assert_eq!(f.press(&bob, "bobs", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);
        let free = f.workspace_at("bobs");
        assert!(f.page(&alice, "/").await.contains("You have had your free trial."));

        f.redeploy(last);
        let (card_before, free_before) = (f.workspace(&card), f.workspace(&free));
        for owner in [&alice, &bob] {
            let page = f.page(owner, "/").await;
            assert!(!page.contains("Start free trial") && !page.contains("A card is required"), "{page}");
        }
        let page = f.page(&bob, "/").await;
        assert!(page.contains("Free trial until") && page.contains("Choose a plan"));
        f.drain(f.since + DAY).await;
        assert_eq!((f.workspace(&card), f.workspace(&free)), (card_before.clone(), free_before));

        // Bob's ends now. He comes back with a plan.
        f.conn(|c| {
            c.execute("UPDATE workspaces SET billing_access_until = ?1 WHERE id = ?2", params![f.since, free]).unwrap()
        });
        f.drain(f.since + DAY).await;
        assert_eq!((f.workspace(&free).0.as_str(), f.workspace(&free).1.as_str()), ("open_trial_ended", "suspended"));
        assert_eq!(f.workspace(&card), card_before);
        assert!(f.page(&bob, "/").await.contains("Choose a plan"));
        assert_eq!(f.checkout(&bob, &free, "1", "0").await, StatusCode::OK);
        f.activate(1, "sub_bob", "cus_bob", f.since + DAY);
        f.drain(f.since + DAY + 60).await;
        assert_eq!((f.workspace(&free).0.as_str(), f.workspace(&free).1.as_str()), ("paid", "active"));

        let paid_through = f.renewal("sub_first", "pay_first", first_charge, "succeeded");
        f.drain(first_charge).await;
        assert_eq!(f.workspace(&card).0, "paid");
        assert_eq!(f.workspace(&card).3, Some(paid_through));
    }
}

#[tokio::test]
async fn an_open_trial_is_the_only_one_after_the_switch_moves_back() {
    let mut f = Fixture::with_trials(open(3, 2)).await;
    let owner = f.owner("alex");
    assert_eq!(f.press(&owner, "studio", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);
    f.redeploy(Trials::default());
    // A page from before the switch moved back asks for a trial that has gone.
    let late = f.owner("late");
    let page = html(f.press(&late, "lates", SOLO, "trial").await, StatusCode::CONFLICT).await;
    assert!(page.contains("Reserve workspace") && !page.contains("Start free trial"));
    // The next workspace of an owner who had one is charged today.
    assert_eq!(f.press(&owner, "second", SOLO, "").await.status(), StatusCode::SEE_OTHER);
    let second = f.workspace_at("second");
    let review = f.review(&owner, &second).await;
    assert!(!review.contains("free trial") && !review.contains("-day trial"), "{review}");
    assert_eq!(f.checkout(&owner, &second, "1", "14").await, StatusCode::CONFLICT);
    assert_eq!(f.checkout(&owner, &second, "1", "0").await, StatusCode::OK);
    assert_eq!(f.rows("owner_trials"), 0);
}

#[tokio::test]
async fn one_mailbox_gets_one_trial_however_it_is_spelt() {
    let f = Fixture::with_trials(open(100, 100)).await;
    let trials = f.state.trials;
    let db = &f.state.db;
    let start =
        |name: &str, email: &str| f.try_start(db, &f.person(name, email), &format!("studio-{name}"), trials, f.since);
    let first = created(start("one", "Sam.Smith@gmail.com"));
    assert_eq!(refused(start("two", "samsmith+work@googlemail.com")), TrialOffer::Used);
    created(start("three", "sam.smith@example.test"));
    assert_eq!(refused(start("four", "sam.smith+again@Example.test")), TrialOffer::Used);
    // Only Gmail ignores dots.
    created(start("five", "samsmith@example.test"));
    // The claim outlives the workspace.
    f.conn(|c| c.execute("UPDATE workspaces SET access_state = 'deleted' WHERE id = ?1", [&first]).unwrap());
    assert_eq!(refused(start("six", "s.a.m.smith@gmail.com")), TrialOffer::Used);
    // Nobody starts without an address that has been checked.
    let unverified = f.owner_with_email("seven", None);
    assert_eq!(f.press(&unverified, "studio-seven", SOLO, "trial").await.status(), StatusCode::FORBIDDEN);
    assert_eq!((f.rows("workspaces"), f.rows("open_trials")), (3, 3));
}

#[tokio::test]
async fn an_owner_who_had_a_card_trial_gets_no_second_one() {
    let mut f = Fixture::configured(None, Admission::Open).await;
    let (_, alice, _) = f.start_trial().await;
    f.redeploy(open(3, 2));
    let twin = f.owner_with_email("twin", Some("owner_alice+two@example.test"));
    for owner in [&alice, &twin] {
        let page = f.page(owner, "/").await;
        assert!(page.contains("You have had your free trial. A new workspace starts with a plan."));
        assert_eq!(f.press(owner, "again", SOLO, "trial").await.status(), StatusCode::CONFLICT);
    }
    assert_eq!(f.rows("open_trials"), 0);
    assert_eq!(f.press(&f.owner("sam"), "sams", SOLO, "trial").await.status(), StatusCode::SEE_OTHER);
}

/// The pages at each point of a trial, on a desktop and a phone, light and dark. It needs
/// `atlas-verify.mjs up --preview` and leaves its pictures where the verify skill keeps them.
#[tokio::test]
#[ignore = "Run with the verify skill and Playwright installed in hub"]
async fn open_trial_browser() {
    for flags in [&[][..], &["--dark"], &["--phone"], &["--phone", "--dark"]] {
        let f = Fixture::with_trials(open(3, 100)).await;
        let mut owners = HashMap::new();
        let mut ids = HashMap::new();
        for (name, plan, seats, left) in [
            ("running", "solo", 1, 9 * DAY + 3 * 3600),
            ("soon", "team", 5, 2 * DAY + 5 * 3600),
            ("paused", "team", 4, 0),
            ("back", "solo", 1, 0),
        ] {
            owners.insert(name, f.owner(name));
            let id = Uuid::new_v4().to_string();
            f.reserve_with_id(name, plan, seats, &id, &format!("{name}-studio"));
            f.begin_trial(name, &id, f.since + left - TRIAL);
            ids.insert(name, id);
        }
        f.drain(f.since).await;
        assert_eq!(f.checkout(&owners["back"], &ids["back"], "1", "0").await, StatusCode::OK);
        f.activate(0, "sub_back", "cus_back", f.since);
        f.drain(f.since + 60).await;
        f.conn(|c| {
            c.execute_batch(
                "UPDATE workspaces SET display_name = 'Studio', observed_state = 'ready';
                 INSERT INTO resources (workspace_id, upstream_addr, provision_step, provision_generation)
                 SELECT id, '127.0.0.1:' || rowid, 'complete', generation FROM workspaces;",
            )
            .unwrap()
        });
        for name in ["new", "late"] {
            owners.insert(name, f.owner(name));
        }
        let cookies: HashMap<_, _> = owners.iter().map(|(name, (cookie, _))| (name, cookie)).collect();
        // The workspace started in the browser becomes ready while its owner looks.
        let state = f.state.clone();
        let finish = move || async move {
            let sql = "INSERT INTO resources (workspace_id, upstream_addr, provision_step, provision_generation)
                 SELECT id, '127.0.0.1:1000', 'complete', generation FROM workspaces WHERE owner_id = 'new'";
            state.db.with_connection(|c| Ok(c.execute(sql, [])?)).unwrap();
        };
        let app = Router::new().route("/test/finish", axum::routing::post(finish)).fallback_service(f.app.clone());
        let server = Server::start(app).await;
        let owners = ("TEST_OWNERS", json!(cookies).to_string());
        comp::run_script("krnl/tools/cloud-trial.mjs", flags, server.address, owners).await;
        assert_eq!(f.count("SELECT count(*) FROM open_trials WHERE owner_id = 'new'"), 1);
    }
}

#[test]
fn the_settings_are_read_once_and_bad_ones_stop_the_start() {
    let read = |pairs: &'static [(&str, &str)]| {
        Trials::read(|key| pairs.iter().find(|(name, _)| *name == key).map(|(_, value)| (*value).to_owned()))
    };
    let safe = read(&[]).unwrap();
    assert_eq!(
        safe,
        Trials { open: false, max_open: 3, max_per_day: 2, sleep: false, solo_sleep: false, seats: false }
    );
    assert_eq!(read(&[("KRNL_CLOUD_TRIAL", "card")]).unwrap(), safe);
    assert_eq!(
        read(&[
            ("KRNL_CLOUD_TRIAL", "open"),
            ("KRNL_CLOUD_TRIAL_MAX_OPEN", "7"),
            ("KRNL_CLOUD_TRIAL_MAX_PER_DAY", "0")
        ])
        .unwrap(),
        open(7, 0)
    );
    assert_eq!(read(&[("KRNL_CLOUD_TRIAL_SLEEP", "off")]).unwrap(), safe);
    assert_eq!(read(&[("KRNL_CLOUD_TRIAL_SLEEP", "on")]).unwrap(), Trials { sleep: true, ..safe });
    assert_eq!(read(&[("KRNL_CLOUD_SOLO_SLEEP", "on")]).unwrap(), Trials { solo_sleep: true, ..safe });
    assert_eq!(read(&[("KRNL_CLOUD_SEAT_SPACE", "on")]).unwrap(), Trials { seats: true, ..safe });
    for (name, value) in [
        ("KRNL_CLOUD_TRIAL_SLEEP", "true"),
        ("KRNL_CLOUD_TRIAL_SLEEP", ""),
        ("KRNL_CLOUD_SOLO_SLEEP", "yes"),
        ("KRNL_CLOUD_TRIAL", "on"),
        ("KRNL_CLOUD_TRIAL", ""),
        ("KRNL_CLOUD_TRIAL_MAX_OPEN", "-1"),
        ("KRNL_CLOUD_TRIAL_MAX_OPEN", "many"),
        ("KRNL_CLOUD_TRIAL_MAX_PER_DAY", "1.5"),
    ] {
        let error = Trials::read(|key| (key == name).then(|| value.to_owned())).unwrap_err();
        assert!(error.to_string().contains(name), "{error}");
    }
}

#[test]
fn days_left_are_whole_and_never_too_few() {
    for (left, days) in [(TRIAL, 14), (TRIAL - 1, 14), (DAY + 1, 2), (DAY, 1), (1, 1), (0, 0), (-1, 0), (-DAY, 0)] {
        assert_eq!(trial::days_left(1_900_000_000 + left, 1_900_000_000), days, "{left}");
    }
}
