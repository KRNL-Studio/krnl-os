//! The Personal space that comes with a Team seat. Nothing here has a provider that charges for it.
use super::*;
use crate::billing::seat::{self, STAYS};
use crate::db::Admission;
use crate::email::tests::{assert_no_delivery, send_one};
use crate::tests::ui_tests::{check_copy, check_page};

const ON: Trials = Trials { open: false, max_open: 3, max_per_day: 2, sleep: false, solo_sleep: false, seats: true };
const MONTH: i64 = 30 * DAY;

impl Fixture {
    async fn with_seats() -> Self {
        let mut fixture = Self::configured(None, Admission::Invite).await;
        fixture.redeploy(ON);
        fixture
    }

    /// A team that Tess pays for.
    fn team(&self) -> String {
        self.owner("tess");
        let id = self.reserve("tess", "team", 5);
        self.set(&id, "billing_state = 'paid', access_state = 'active', slug = 'team', billing_access_until = 1 << 60");
        id
    }

    fn set(&self, id: &str, change: &str) {
        self.conn(|c| c.execute(&format!("UPDATE workspaces SET {change} WHERE id = ?1"), [id]).unwrap());
    }

    fn seat(&self, team: &str, who: &str, role: &str, state: &str) {
        self.conn(|c| {
            c.execute(
                "INSERT INTO cloud_people (id, workspace, email, role, member, account, expires, state, revision,
                                           confirmed_until, projects)
                 VALUES (?2, ?1, ?2 || '@example.test', ?3, ?2, ?2, 1, ?4, 1, 1 << 60, '[]')",
                [team, who, role, state],
            )
            .unwrap()
        });
    }

    fn leave(&self, who: &str) {
        self.conn(|c| c.execute("DELETE FROM cloud_people WHERE account = ?1", [who]).unwrap());
    }

    fn offered(&self, who: &str) -> bool {
        self.conn(|c| seat::offer(c, self.state.trials.seats, who, self.since).unwrap())
    }

    fn sweep(&self, at: i64) {
        let (on, db) = (self.state.trials.seats, &self.state.db);
        db.with_connection(|c| seat::sweep(c, on, "test", at)).unwrap();
    }

    async fn open_personal(&self, who: &(String, String), slug: &str) -> Response {
        let (terms, privacy) = crate::ui::checkout_versions();
        self.open_after(who, slug, (terms, privacy)).await
    }

    async fn open_after(&self, who: &(String, String), slug: &str, versions: (u32, u32)) -> Response {
        let (terms, privacy) = (versions.0.to_string(), versions.1.to_string());
        let fields = [
            ("csrf_token", who.1.as_str()),
            ("display_name", "Personal"),
            ("slug", slug),
            ("plan", "solo"),
            ("seats", "1"),
            ("terms_version", &terms),
            ("privacy_version", &privacy),
            ("start", "seat"),
        ];
        self.post(who, "/workspaces", ORIGIN, &fields).await
    }

    fn solo_of(&self, who: &str) -> String {
        self.conn(|c| {
            c.query_row("SELECT id FROM workspaces WHERE owner_id = ?1 AND plan = 'solo'", [who], |r| r.get(0)).unwrap()
        })
    }

    /// Sam has a seat in Tess's team and the Personal space it brings.
    async fn sam() -> (Self, (String, String), String, String) {
        let f = Self::with_seats().await;
        let team = f.team();
        let sam = f.owner("sam");
        f.seat(&team, "sam", "member", "active");
        assert_eq!(f.open_personal(&sam, "sams").await.status(), StatusCode::SEE_OTHER);
        let id = f.solo_of("sam");
        (f, sam, team, id)
    }
}

async fn html(response: Response, status: StatusCode) -> String {
    let html = check_page(response, status, "same-origin").await;
    check_copy(&html, "/");
    html
}

#[tokio::test]
async fn only_a_paid_seat_brings_one_and_only_while_the_setting_is_on() {
    let mut f = Fixture::with_seats().await;
    let team = f.team();
    for (who, role, state) in [
        ("ana", "admin", "active"),
        ("mel", "member", "active"),
        ("gus", "guest", "active"),
        ("ed", "member", "removing"),
    ] {
        f.owner(who);
        f.seat(&team, who, role, state);
    }
    f.owner("nobody");
    let all = |f: &Fixture| ["tess", "ana", "mel", "gus", "ed", "nobody"].map(|who| f.offered(who));
    assert_eq!(all(&f), [true, true, true, false, false, false]);

    // The team has not paid, or no longer does.
    for change in ["billing_state = 'open_trial'", "billing_state = 'trialing'", "access_state = 'suspended'"] {
        f.set(&team, change);
        assert_eq!(all(&f), [false; 6], "{change}");
        f.set(&team, "billing_state = 'paid', access_state = 'active'");
    }
    f.set(&team, &format!("billing_access_until = {}", f.since));
    assert_eq!(all(&f), [false; 6]);
    // A late payment is still in its days of grace, and an operator can give a team the whole product.
    for state in ["past_due", "comp"] {
        f.set(&team, &format!("billing_access_until = 1 << 60, billing_state = '{state}'"));
        assert!(f.offered("mel"), "{state}");
    }

    f.conn(|c| c.execute("UPDATE cloud_people SET deletion_at = ?1 WHERE id = 'mel'", [f.since]).unwrap());
    assert!(!f.offered("mel"), "their account is on its way out");

    // Whoever has a Personal space already does not need another. One that is gone does not count.
    let own = f.reserve("ana", "solo", 1);
    assert!(f.offered("ana"), "an address that is only held is not a space");
    f.set(&own, "billing_state = 'paid', access_state = 'active', billing_access_until = 1 << 60");
    assert!(!f.offered("ana"));
    f.set(&own, "billing_state = 'cancelled', access_state = 'deleted'");
    assert!(f.offered("ana"));

    f.redeploy(Trials { seats: false, ..ON });
    assert_eq!(all(&f), [false; 6]);
}

#[tokio::test]
async fn one_press_opens_it_and_a_second_press_finds_it() {
    let f = Fixture::with_seats().await;
    let team = f.team();
    let sam = f.owner("sam");
    // The person has no invite to KRNL Cloud. Their team let them in.
    let before = f.page(&sam, "/").await;
    assert!(!before.contains("Personal space"));
    assert_eq!(f.open_personal(&sam, "sams").await.status(), StatusCode::CONFLICT);
    assert_eq!(f.count("SELECT count(*) FROM workspaces WHERE owner_id = 'sam'"), 0);

    f.seat(&team, "sam", "member", "active");
    let page = f.page(&sam, "/").await;
    for text in ["Your Personal space", "there is nothing to pay", "stays open for 30 days"] {
        assert!(page.contains(text), "{text}");
    }
    assert!(!page.contains(crate::RESERVATIONS_CLOSED), "an offer and a refusal on one page");
    // Refused without a trace: old Terms, a bad address and one that is taken.
    let (terms, privacy) = crate::ui::checkout_versions();
    assert_eq!(f.open_after(&sam, "sams", (terms - 1, privacy)).await.status(), StatusCode::CONFLICT);
    let again = html(f.open_personal(&sam, "-").await, StatusCode::UNPROCESSABLE_ENTITY).await;
    assert!(again.contains("Choose a different address.") && again.contains("Open your Personal space"));
    let again = html(f.open_personal(&sam, "team").await, StatusCode::CONFLICT).await;
    assert!(again.contains("That address is taken.") && again.contains(r#"value="team""#));
    assert_eq!(f.count("SELECT count(*) FROM workspaces WHERE owner_id = 'sam'"), 0);

    for _ in 0..2 {
        let opened = f.open_personal(&sam, "sams").await;
        assert_eq!(opened.status(), StatusCode::SEE_OTHER);
        assert_eq!(opened.headers()[header::LOCATION], format!("/workspaces/{}/status", f.solo_of("sam")));
        assert_eq!(f.count("SELECT count(*) FROM seat_spaces"), 1);
        assert_eq!(f.count("SELECT count(*) FROM jobs WHERE action = 'provision'"), 1);
    }
    let refused = html(f.open_personal(&sam, "second").await, StatusCode::CONFLICT).await;
    assert!(refused.contains("one for each person"), "{refused}");
    let id = f.solo_of("sam");
    assert_eq!(f.workspace(&id), ("seat".into(), "active".into(), "unprovisioned".into(), Some(STAYS), None));
    assert_eq!(f.count("SELECT terms_version FROM seat_spaces"), i64::from(terms));
    assert_eq!(
        f.count("SELECT count(*) FROM audit WHERE event = 'billing.seat_space_started' AND actor_id = 'sam'"),
        1
    );
    assert_eq!(f.count("SELECT count(*) FROM email_outbox"), 0);
    assert_eq!(f.fake.lock().unwrap().requests, 0, "the payment provider hears nothing");

    let page = f.page(&sam, "/").await;
    assert!(page.contains("It comes with your Team seat, so there is nothing to pay."));
    assert!(page.contains("Wait while we set it up"));
    assert!(!page.contains("Open your Personal space") && !page.contains("Choose a plan"));
    assert_eq!(f.checkout(&sam, &id, "1", "0").await, StatusCode::CONFLICT, "there is nothing to buy");
}

#[tokio::test]
async fn two_presses_at_once_open_one() {
    let f = Fixture::with_seats().await;
    let team = f.team();
    let sam = f.owner("sam");
    f.seat(&team, "sam", "member", "active");
    let (one, two) = tokio::join!(f.open_personal(&sam, "sams"), f.open_personal(&sam, "sam-too"));
    let mut both = [one.status(), two.status()];
    both.sort();
    assert_eq!(both, [StatusCode::SEE_OTHER, StatusCode::CONFLICT]);
    assert_eq!(f.count("SELECT count(*) FROM workspaces WHERE owner_id = 'sam'"), 1);
}

#[tokio::test]
async fn a_seat_that_ends_leaves_a_month_to_choose_and_a_new_one_takes_it_all_back() {
    let (f, sam, team, id) = Fixture::sam().await;
    let (db, left) = (&f.state.db, f.since + DAY);
    f.sweep(left);
    assert_eq!(f.workspace(&id).3, Some(STAYS));
    f.leave("sam");
    for later in [left, left + 60, left + DAY] {
        f.sweep(later);
        assert_eq!(f.workspace(&id).3, Some(left + MONTH), "the month is counted once");
    }
    let mail = send_one(db, left).await;
    assert_eq!(mail["to"], json!(["sam@example.test"]));
    let text = mail["text"].as_str().unwrap();
    let until = crate::email::date(left + MONTH).unwrap();
    for said in [&*until, "Nothing changes yet", "choose a plan", "export your data", "you are not charged"] {
        assert!(text.contains(said), "{said}: {text}");
    }
    let page = f.page(&sam, "/").await;
    assert!(page.contains("You no longer have the Team seat this space came with."), "{page}");
    assert!(page.contains(&crate::ui::when(left + MONTH)) && page.contains("Choose a plan"));

    // Back in a team before the month is over.
    f.seat(&team, "sam", "admin", "active");
    f.sweep(left + 2 * DAY);
    assert_eq!(f.workspace(&id).3, Some(STAYS));
    f.drain(left + MONTH).await;
    assert_eq!(f.workspace(&id).1, "active");
    assert_no_delivery(db, left + MONTH).await;
}

#[tokio::test]
async fn an_email_that_is_no_longer_true_is_not_sent() {
    let (f, _, team, id) = Fixture::sam().await;
    f.leave("sam");
    f.sweep(f.since + DAY);
    f.seat(&team, "sam", "member", "active");
    f.sweep(f.since + DAY + 60);
    assert_no_delivery(&f.state.db, f.since + DAY + 60).await;
    // It ends again, on another day.
    f.leave("sam");
    f.sweep(f.since + 5 * DAY);
    assert_eq!(f.workspace(&id).3, Some(f.since + 5 * DAY + MONTH));
    send_one(&f.state.db, f.since + 5 * DAY).await;
}

#[tokio::test]
async fn after_the_month_it_is_paused_and_its_data_kept_for_another() {
    let (mut f, sam, team, id) = Fixture::sam().await;
    f.set(&team, "access_state = 'suspended'");
    // Turning the setting off changes nothing for whoever has one.
    f.redeploy(Trials { seats: false, ..ON });
    let (left, end) = (f.since - MONTH, f.since);
    f.sweep(left);
    send_one(&f.state.db, left).await;
    f.drain(end - 1).await;
    assert_eq!(f.workspace(&id).1, "active");
    f.drain(end).await;
    let paused = ("seat_ended".into(), "suspended".into(), "unprovisioned".into(), Some(end), Some(end + MONTH));
    assert_eq!(f.workspace(&id), paused);
    let mail = send_one(&f.state.db, end).await;
    assert_eq!(mail["subject"], "Your Personal space on KRNL Cloud is paused");
    let text = mail["text"].as_str().unwrap();
    assert!(text.contains("Nothing is deleted yet") && text.contains(&crate::email::date(end + MONTH).unwrap()));
    let page = f.page(&sam, "/").await;
    assert!(page.contains("The Team seat this space came with has ended and this workspace is paused."), "{page}");
    assert!(page.contains("Choose a plan"));

    // A plan opens it again, and nothing is free then.
    assert_eq!(f.checkout(&sam, &id, "1", "0").await, StatusCode::OK);
    f.activate(0, "sub_sam", "cus_sam", end);
    f.drain(end + 60).await;
    assert_eq!((f.workspace(&id).0.as_str(), f.workspace(&id).1.as_str()), ("paid", "active"));
    f.sweep(end + DAY);
    assert_eq!(f.workspace(&id).0, "paid", "what they pay for is theirs");
}

#[tokio::test]
async fn a_plan_chosen_in_the_month_is_first_charged_when_it_is_over() {
    let (f, sam, _, id) = Fixture::sam().await;
    f.leave("sam");
    f.sweep(f.since);
    let review = f.review(&sam, &id).await;
    assert!(review.contains("You keep the free days you have left.") && review.contains("$19"), "{review}");
    assert_eq!(f.checkout(&sam, &id, "1", "30").await, StatusCode::OK);
    assert_eq!(f.fake.lock().unwrap().checkouts[0]["subscription_data"]["trial_period_days"], 30);
    let charge = f.activate(0, "sub_sam", "cus_sam", f.since);
    f.drain(f.since + 60).await;
    assert_eq!(f.workspace(&id), ("trialing".into(), "active".into(), "unprovisioned".into(), Some(charge), None));
    assert!(charge >= f.since + MONTH);
}

#[tokio::test]
async fn a_personal_space_on_trial_becomes_the_seats() {
    let f = Fixture::with_seats().await;
    let team = f.team();
    for (who, started) in [("sam", f.since), ("kit", f.since - 20 * DAY)] {
        f.owner(who);
        let id = f.reserve(who, "solo", 1);
        f.begin_trial(who, &id, started);
    }
    f.drain(f.since).await;
    let (sam, kit) = (f.solo_of("sam"), f.solo_of("kit"));
    assert_eq!((f.workspace(&sam).0.as_str(), f.workspace(&kit).0.as_str()), ("open_trial", "open_trial_ended"));
    f.sweep(f.since);
    assert_eq!(f.workspace(&sam).0, "open_trial", "no seat yet");
    for who in ["sam", "kit"] {
        f.seat(&team, who, "member", "active");
        assert!(!f.offered(who), "they have one already");
    }
    f.sweep(f.since);
    for id in [&sam, &kit] {
        assert_eq!(f.workspace(id), ("seat".into(), "active".into(), "unprovisioned".into(), Some(STAYS), None));
    }
    assert_no_delivery(&f.state.db, f.since + 20 * DAY).await;
}

/// The dashboard at each point of a seat's Personal space, on a desktop and a phone, light and dark. Run it as
/// trial.rs says.
#[tokio::test]
#[ignore = "Run with the verify skill and Playwright installed in hub"]
async fn seat_browser() {
    for flags in [&[][..], &["--dark"], &["--phone"], &["--phone", "--dark"]] {
        let f = Fixture::with_seats().await;
        let team = f.team();
        let mut owners = HashMap::new();
        for who in ["new", "has", "left", "paused"] {
            owners.insert(who, f.owner(who));
            f.seat(&team, who, "member", "active");
            if who != "new" {
                assert_eq!(f.open_personal(&owners[who], &format!("{who}-own")).await.status(), StatusCode::SEE_OTHER);
            }
        }
        f.leave("paused");
        f.sweep(f.since - MONTH);
        f.leave("left");
        f.sweep(f.since);
        f.drain(f.since).await;
        f.conn(|c| {
            c.execute_batch(
                "UPDATE workspaces SET display_name = iif(plan = 'team', 'KRNL Studio', 'Personal'), observed_state = 'ready';
                 INSERT INTO resources (workspace_id, upstream_addr, provision_step, provision_generation)
                 SELECT id, '127.0.0.1:' || rowid, 'complete', generation FROM workspaces;",
            )
            .unwrap()
        });
        let cookies: HashMap<_, _> = owners.iter().map(|(name, (cookie, _))| (name, cookie)).collect();
        let server = Server::start(f.app.clone()).await;
        let owners = ("TEST_OWNERS", json!(cookies).to_string());
        comp::run_script("krnl/tools/cloud-seat.mjs", flags, server.address, owners).await;
        assert_eq!(f.workspace(&f.solo_of("new")).0, "seat");
    }
}
