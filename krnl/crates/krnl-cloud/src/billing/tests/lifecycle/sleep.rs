//! A trial that sleeps, with its real core for the backups and one that keeps a list for the gateway.
use axum::extract::ConnectInfo;
use tokio::sync::Notify;

use super::*;
use crate::billing::seat;
use crate::provisioning::sleep::{self, IDLE};

const PLACE: &str = "hello.krnlcloud.test";
const HELLO: &str = r#"{"action":"runner_poll","args":{}}"#;
/// What a paired computer asks again after each hello, with its key inside the call.
const LISTEN: &str =
    r#"{"kind":"query","path":"agentLive:runnerWatch","args":{"token":"k","agent":"a@mac","device":"mac"}}"#;

impl Workspace {
    /// One turn of the sleep worker, and what it sent Fly.
    async fn rest(&self) -> Vec<String> {
        self.rest_as(Trials { sleep: true, ..Trials::default() }).await
    }

    async fn rest_as(&self, trials: Trials) -> Vec<String> {
        let state = &self.dashboard.state;
        sleep::tick(&state.db, state.provisioning.as_ref().unwrap(), &state.gateway, trials).await.unwrap();
        self.cloud.commands()
    }

    async fn sleep(&self) {
        self.cloud.commands();
        self.clock.pass(IDLE);
        assert_eq!(self.rest().await, ["suspend"]);
    }

    fn resource(&self, column: &str) -> Option<String> {
        self.dashboard.conn(|c| c.query_row(&format!("SELECT {column} FROM resources"), [], |r| r.get(0)).unwrap())
    }
}

#[tokio::test]
async fn a_trial_that_ends_asleep_gets_its_final_backup_and_stops_for_good() {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    f.sleep().await;
    let slept = f.resource("last_verified_backup").unwrap();
    assert!(f.objects.lock().unwrap().objects.contains_key(&format!("{slept}.ok")));
    let end = d.since + 14 * DAY;
    f.clock.pass(end - f.clock.now());
    f.drain(end).await;
    assert_eq!(d.workspace(&f.id).1, "suspended");
    assert_eq!(f.cloud.commands(), ["start", "stop"]);
    let last = f.resource("last_verified_backup").unwrap();
    assert_ne!(last, slept);
    assert!(f.objects.lock().unwrap().objects.contains_key(&format!("{last}.ok")));
    assert!(f.rest().await.is_empty());
    assert_eq!(f.cloud.machine_state(), "stopped");
}

#[tokio::test]
async fn choosing_a_plan_while_it_sleeps_makes_it_always_on() {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    let config = f.cloud.machine_config();
    f.sleep().await;
    assert_eq!(d.checkout(&f.owner, &f.id, "1", "14").await, StatusCode::OK);
    assert_eq!(f.rest().await, ["start"]);
    f.clock.pass(IDLE);
    assert!(f.rest().await.is_empty(), "the payment page is open");
    let created = d.count("SELECT created_at FROM checkout_attempts");
    d.activate(0, "sub_plan", "cus_plan", created);
    f.drain(created + 30).await;
    assert_eq!(d.workspace(&f.id).0, "trialing", "the plan is chosen, and the days left stay free");
    f.clock.pass(DAY);
    assert!(f.rest().await.is_empty());
    assert_eq!(f.cloud.machine_state(), "started");
    // It never had another shape, so there was nothing to change and no restart.
    assert_eq!(f.cloud.machine_config(), config);
}

#[tokio::test]
async fn an_export_wakes_it() {
    let f = Workspace::setup(Opened::Trial).await;
    f.sleep().await;
    let response = f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let state = &f.dashboard.state;
    let at = now();
    assert!(queue::export_tick(&state.db, "test", state.provisioning.as_deref().unwrap(), move || at).await.unwrap());
    assert_eq!(f.cloud.commands(), ["start"]);
    assert_eq!(f.dashboard.count("SELECT count(*) FROM email_outbox WHERE kind = 'export_ready'"), 1);
}

#[tokio::test]
async fn somebody_invited_wakes_it_and_the_guest_check_does_not() {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    d.owner("gus");
    d.conn(|c| {
        c.execute(
            "INSERT INTO cloud_people (id, workspace, email, role, member, account, digest, expires, state, membership,
                                       revision, confirmed_until, projects)
             VALUES ('guest', ?1, 'gus@example.test', 'guest', 'm1', 'gus', NULL, 1, 'active', 'om_1', 7, 99, '[]')",
            [&f.id],
        )
        .unwrap()
    });
    let due = || d.conn(|c| crate::people::due(c, now()).unwrap());
    assert_eq!(due(), [("guest".to_owned(), Some(f.id.clone()))]);
    f.sleep().await;
    assert_eq!(due(), [("guest".to_owned(), None)]);
    // Here the core that would answer is not on the network. The wake comes before the call.
    assert!(crate::people::ask(&d.state, &f.id, None, None, &[]).await.is_err());
    assert_eq!(f.cloud.commands(), ["start"]);
}

const SOLO: Trials = Trials { open: false, max_open: 3, max_per_day: 2, sleep: false, solo_sleep: true, seats: false };

/// A Solo workspace that its owner paid for at a checkout, nobody using it, and when the paid time ends.
async fn paid_solo() -> (Workspace, i64) {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    // The trial is over, so the first charge is today.
    d.conn(|c| c.execute("UPDATE workspaces SET billing_access_until = ?1", [d.since]).unwrap());
    f.drain(d.since).await;
    assert_eq!(d.checkout(&f.owner, &f.id, "1", "0").await, StatusCode::OK);
    let created = d.count("SELECT created_at FROM checkout_attempts");
    let paid_through = d.activate(0, "sub_solo", "cus_alice", created);
    f.drain(created + 30).await;
    assert_eq!(d.workspace(&f.id).0, "paid");
    assert_eq!(f.cloud.machine_state(), "started");
    // All that is left is the regular check of the subscription.
    assert_eq!(d.count("SELECT count(*) FROM jobs"), 1);
    assert_eq!(d.count("SELECT count(*) FROM jobs WHERE action = 'subscription'"), 1);
    f.cloud.commands();
    f.clock.pass(IDLE);
    (f, paid_through)
}

/// Its access has ended: it was woken for one last backup and stopped, and nothing starts it again.
async fn closed_for_good(f: &Workspace, slept: &str) {
    assert_eq!(f.dashboard.workspace(&f.id).1, "suspended");
    assert_eq!(f.cloud.commands(), ["start", "stop"]);
    let last = f.resource("last_verified_backup").unwrap();
    assert_ne!(last, slept);
    assert!(f.objects.lock().unwrap().objects.contains_key(&format!("{last}.ok")));
    assert!(f.rest_as(SOLO).await.is_empty());
    assert_eq!(f.cloud.machine_state(), "stopped");
}

#[tokio::test]
async fn a_paid_solo_workspace_sleeps_through_its_billing_check_and_closes_when_its_plan_lapses() {
    let (f, paid_through) = paid_solo().await;
    let d = &f.dashboard;
    assert_eq!(f.rest_as(SOLO).await, ["suspend"]);
    let slept = f.resource("last_verified_backup").unwrap();

    let due = || d.count("SELECT run_after FROM jobs WHERE action = 'subscription'");
    let (check, asked) = (due(), d.fake.lock().unwrap().requests);
    f.clock.pass(check - f.clock.now());
    assert!(f.rest_as(SOLO).await.is_empty(), "a check that is due does not wake it");
    f.drain(check).await;
    assert!(d.fake.lock().unwrap().requests > asked, "the check ran");
    assert!(due() > check);
    assert_eq!(d.count("SELECT count(*) FROM jobs"), 1);
    assert!(f.rest_as(SOLO).await.is_empty());
    assert_eq!(f.resource("sleep_step").as_deref(), Some("asleep"));

    d.fake.lock().unwrap().subscriptions.get_mut("sub_solo").unwrap()["cancel_at_next_billing_date"] = json!(true);
    f.clock.pass(paid_through - f.clock.now());
    f.drain(paid_through).await;
    closed_for_good(&f, &slept).await;
}

#[tokio::test]
async fn a_full_refund_closes_a_paid_solo_workspace_that_sleeps() {
    let (f, _) = paid_solo().await;
    assert_eq!(f.rest_as(SOLO).await, ["suspend"]);
    let slept = f.resource("last_verified_backup").unwrap();
    f.clock.pass(DAY);
    let at = f.clock.now();
    f.dashboard.refund("ref_full", "pay_initial_0", 1900, at).await;
    f.drain(at).await;
    closed_for_good(&f, &slept).await;
}

#[tokio::test]
async fn any_other_work_still_keeps_a_paid_solo_workspace_awake() {
    let (f, _) = paid_solo().await;
    let response = f.request(&f.owner, Method::POST, "export", Value::Null, HOST).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    f.clock.pass(IDLE);
    assert!(f.rest_as(SOLO).await.is_empty());
    assert_eq!(f.cloud.machine_state(), "started");
}

/// Bea's team, where the owner of this workspace has a seat.
fn seated(d: &Fixture) {
    d.owner("bea");
    let team = d.reserve("bea", "team", 2);
    d.conn(|c| {
        c.execute(
            "UPDATE workspaces SET billing_state = 'paid', access_state = 'active', slug = 'beas',
                    billing_access_until = 1 << 60 WHERE id = ?1",
            [&team],
        )
        .unwrap();
        c.execute(
            "INSERT INTO cloud_people (id, workspace, email, role, member, account, expires, state, revision, confirmed_until)
             VALUES ('seat', ?1, 'owner@example.test', 'member', 'm1', ?2, 1, 'active', 1, 1 << 60)",
            [&team, OWNER],
        )
        .unwrap();
    });
}

fn seats_change(f: &Workspace) {
    let at = f.clock.now();
    f.dashboard.state.db.with_connection(|c| seat::sweep(c, true, "test", at)).unwrap();
}

#[tokio::test]
async fn the_personal_space_of_a_seat_sleeps_whatever_trials_do_and_a_new_seat_wakes_it_from_its_pause() {
    let f = Workspace::setup(Opened::Trial).await;
    let d = &f.dashboard;
    let state = &d.state;
    let tick = || async {
        sleep::tick(&state.db, state.provisioning.as_ref().unwrap(), &state.gateway, Trials::default()).await.unwrap();
        f.cloud.commands()
    };
    f.cloud.commands();
    f.clock.pass(IDLE);
    assert!(tick().await.is_empty(), "trials do not sleep here");
    seated(d);
    seats_change(&f);
    assert_eq!(d.workspace(&f.id).0, "seat");
    assert_eq!(tick().await, ["suspend"]);
    f.clock.pass(DAY);
    assert!(tick().await.is_empty(), "it stays asleep");

    // The seat ends. Its month runs while it sleeps, and then it stops for good with a last backup.
    d.conn(|c| c.execute("DELETE FROM cloud_people WHERE id = 'seat'", []).unwrap());
    seats_change(&f);
    assert!(tick().await.is_empty());
    let end = f.clock.now() + 30 * DAY;
    assert_eq!(d.workspace(&f.id).3, Some(end));
    f.clock.pass(30 * DAY);
    f.drain(end).await;
    assert_eq!((d.workspace(&f.id).0.as_str(), d.workspace(&f.id).1.as_str()), ("seat_ended", "suspended"));
    assert_eq!(f.cloud.commands(), ["start", "stop"]);

    // A seat in another team, while its data is still kept.
    d.conn(|c| {
        c.execute(
            "INSERT INTO cloud_people (id, workspace, email, role, member, account, expires, state, revision, confirmed_until)
             SELECT 'again', id, 'owner@example.test', 'member', 'm2', ?1, 1, 'active', 1, 1 << 60
               FROM workspaces WHERE slug = 'beas'",
            [OWNER],
        )
        .unwrap()
    });
    f.clock.pass(DAY);
    seats_change(&f);
    f.drain(f.clock.now()).await;
    let open = d.workspace(&f.id);
    assert_eq!((open.0.as_str(), open.1.as_str(), open.3, open.4), ("seat", "active", Some(seat::STAYS), None));
    assert_eq!(f.cloud.machine_state(), "started");
}

/// The address of a sleeping trial, in front of a core that keeps a list of what reached it.
struct Site {
    f: Workspace,
    core: Server,
    seen: Arc<Mutex<Vec<String>>>,
    /// Lets the end of a slow answer go.
    release: Arc<Notify>,
}

impl Site {
    async fn asleep() -> Self {
        let mut f = Workspace::setup(Opened::Trial).await;
        f.dashboard.redeploy(Trials { open: true, max_open: 1, max_per_day: 1, sleep: true, ..Trials::default() });
        let (seen, release) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Notify::new()));
        let (list, gate) = (seen.clone(), release.clone());
        let core = Server::start(Router::new().fallback(move |req: Request| {
            let (list, gate) = (list.clone(), gate.clone());
            async move {
                let path = req.uri().path().to_owned();
                let body = to_bytes(req.into_body(), 64 * 1024).await.unwrap();
                list.lock().unwrap().push(format!("{path} {}", String::from_utf8_lossy(&body)));
                if path != "/slow" {
                    return "answered".into_response();
                }
                let parts = futures_util::stream::unfold(0, move |part| {
                    let gate = gate.clone();
                    async move {
                        if part == 1 {
                            gate.notified().await;
                        }
                        (part < 2).then(|| (Ok::<_, std::convert::Infallible>("part"), part + 1))
                    }
                });
                Body::from_stream(parts).into_response()
            }
        }))
        .await;
        let site = Self { f, core, seen, release };
        site.answer_at(site.core.address);
        site.f.sleep().await;
        site
    }

    fn answer_at(&self, address: std::net::SocketAddr) {
        self.f.dashboard.conn(|c| c.execute("UPDATE resources SET upstream_addr = ?1", [address.to_string()]).unwrap());
    }

    async fn send(&self, method: &str, path: &str, header: (&str, &str), body: &str) -> Response {
        self.stream(method, path, header, body.len(), Body::from(body.to_owned())).await
    }

    async fn stream(&self, method: &str, path: &str, header: (&str, &str), length: usize, body: Body) -> Response {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, PLACE)
            .header(header::CONTENT_LENGTH, length)
            .header(header.0, header.1)
            .body(body)
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 9))));
        self.f.dashboard.app.clone().oneshot(request).await.unwrap()
    }

    fn seen(&self) -> Vec<String> {
        std::mem::take(&mut self.seen.lock().unwrap())
    }
}

fn batch(calls: &str) -> String {
    format!(r#"{{"calls":[{calls}]}}"#)
}

const PAGE: (&str, &str) = ("accept", "text/html");
const JSON: (&str, &str) = ("content-type", "application/json");

#[tokio::test]
async fn every_way_in_wakes_it_and_is_answered() {
    let site = Site::asleep().await;
    for (method, path, header, body) in [
        ("GET", "/files/a.png", JSON, ""),
        ("POST", "/api/rpc", JSON, r#"{"calls":[]}"#),
        ("POST", "/api/mcp", JSON, r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#),
        ("POST", "/api/agent", JSON, r#"{"action":"capture"}"#),
        ("POST", "/api/webhooks/github", JSON, "{}"),
    ] {
        let response = site.send(method, path, header, body).await;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(to_bytes(response.into_body(), 1024).await.unwrap(), "answered");
        assert_eq!(site.f.cloud.commands(), ["start"], "{path}");
        assert_eq!(site.seen(), [format!("{path} {body}")]);
        site.f.sleep().await;
    }
}

#[tokio::test]
async fn whoever_opens_a_page_sees_it_wake_at_once_and_then_gets_the_page() {
    let site = Site::asleep().await;
    for path in ["/", "/issues/KRNL-1"] {
        let first = site.send("GET", path, PAGE, "").await;
        assert_eq!(first.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            (&first.headers()["refresh"], &first.headers()["x-krnl-asleep"]),
            (&"1".parse().unwrap(), &"1".parse().unwrap())
        );
        let rules = first.headers()["content-security-policy"].to_str().unwrap().to_owned();
        let first = String::from_utf8(to_bytes(first.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap();
        assert!(first.contains("Waking your workspace") && first.contains("@keyframes wave"), "{first}");
        // The browser drops a style whose hash is not in the page's rules.
        let style = first.split_once("<style>").unwrap().1.split_once("</style>").unwrap().0;
        let hash = STANDARD.encode(Sha256::digest(style));
        assert!(rules.contains(&format!("'sha256-{hash}'")), "{rules}");
        assert!(site.seen().is_empty(), "the page that asks again is the one that is sent on");

        let again = site.send("GET", path, PAGE, "").await;
        assert_eq!(again.status(), StatusCode::OK, "{path}");
        assert_eq!(to_bytes(again.into_body(), 1024).await.unwrap(), "answered");
        assert_eq!(site.f.cloud.commands(), ["start"], "{path}");
        assert_eq!(site.seen(), [format!("{path} ")]);
        site.f.sleep().await;
    }
}

#[tokio::test]
async fn writes_that_arrive_together_are_held_and_each_is_sent_once() {
    let site = Site::asleep().await;
    let bodies: Vec<_> = (10..40).map(|n| format!(r#"{{"write":{n}}}"#)).collect();
    let sent =
        futures_util::future::join_all(bodies.iter().map(|body| site.send("POST", "/api/rpc", JSON, body))).await;
    assert!(sent.iter().all(|response| response.status() == StatusCode::OK));
    assert_eq!(site.f.cloud.commands(), ["start"]);
    let mut seen = site.seen();
    seen.sort();
    assert_eq!(seen, bodies.iter().map(|body| format!("/api/rpc {body}")).collect::<Vec<_>>());
}

#[tokio::test]
async fn a_timer_neither_wakes_it_nor_keeps_it_awake() {
    let site = Site::asleep().await;
    let health = [("GET", "/healthz", JSON, ""), ("GET", "/api/health", JSON, "")];
    for (method, path, header, body) in health {
        let response = site.send(method, path, header, body).await;
        assert_eq!((response.status(), &response.headers()["x-krnl-asleep"]), (StatusCode::OK, &"1".parse().unwrap()));
        // What the desktop app needs to read before it opens a workspace (krnl-desktop remote_homes.rs `Health`).
        let said = json_body(response).await;
        assert_eq!((&said["ok"], &said["ready"], &said["asleep"]), (&json!(true), &json!(true), &json!(true)));
        assert!(said["version"].is_string());
    }
    let (listens, listens_twice) = (batch(LISTEN), batch(&format!("{LISTEN},{LISTEN}")));
    let timers = [
        ("POST", "/api/realtime-token", JSON, "{}"),
        ("GET", "/realtime/v1/websocket", ("upgrade", "websocket"), ""),
        ("POST", "/realtime/v1/api/broadcast", JSON, "{}"),
        ("POST", "/api/rpc", ("x-krnl-background", "1"), r#"{"calls":[]}"#),
        ("POST", "/api/agent", JSON, HELLO),
        ("POST", "/api/agent", JSON, r#"{"action":"heartbeat","args":{}}"#),
        ("POST", "/api/rpc", JSON, listens.as_str()),
        ("POST", "/api/rpc", JSON, listens_twice.as_str()),
    ];
    for (method, path, header, body) in timers {
        let response = site.send(method, path, header, body).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE, "{path}");
        assert_eq!(
            (&response.headers()["retry-after"], &response.headers()["x-krnl-asleep"]),
            (&"60".parse().unwrap(), &"1".parse().unwrap())
        );
        assert_eq!(json_body(response).await["error"]["code"], "waking");
    }
    assert_eq!(site.send("GET", "/", JSON, "").await.status(), StatusCode::OK);
    assert_eq!(site.f.cloud.commands(), ["start"]);
    site.seen();

    site.f.clock.pass(IDLE);
    for (method, path, header, body) in health.into_iter().chain(timers) {
        assert_eq!(site.send(method, path, header, body).await.status(), StatusCode::OK, "{path}");
        assert_eq!(site.seen(), [format!("{path} {body}")], "an agent's call arrives whole");
    }
    assert_eq!(site.f.rest().await, ["suspend"]);
}

/// What only resembles a device's live queries is a use: it wakes the workspace, and starts its idle time again.
#[tokio::test]
async fn a_batch_that_does_more_than_listen_is_a_use() {
    let site = Site::asleep().await;
    let with = |call: &str| batch(&format!("{LISTEN},{call}"));
    let large = LISTEN.replace("a@mac", &"a".repeat(9 * 1024));
    for (what, header, body) in [
        ("another query", JSON, with(r#"{"kind":"query","path":"issues:get","args":{}}"#)),
        ("a change", JSON, with(r#"{"kind":"mutation","path":"issues:create","args":{}}"#)),
        ("a live query as a change", JSON, batch(&LISTEN.replace("query", "mutation"))),
        ("a name that only holds the prefix", JSON, batch(&LISTEN.replace("agentLive:", "issues:agentLive:"))),
        ("a call without a name", JSON, with("{}")),
        ("two lists of calls", JSON, format!(r#"{{"calls":[{LISTEN}],"calls":[]}}"#)),
        ("nothing", JSON, batch("")),
        ("half a request", JSON, batch(LISTEN)[..60].to_owned()),
        ("a large one", JSON, batch(&large)),
        ("a person's own request", ("cookie", "theme=dark"), batch(LISTEN)),
    ] {
        assert_eq!(site.send("POST", "/api/rpc", header, &body).await.status(), StatusCode::OK, "{what}");
        assert_eq!(site.f.cloud.commands(), ["start"], "{what}");
        site.f.clock.pass(IDLE);
        assert_eq!(site.send("POST", "/api/rpc", header, &body).await.status(), StatusCode::OK, "{what}");
        assert!(site.f.rest().await.is_empty(), "{what}");
        assert_eq!(site.seen(), [format!("/api/rpc {body}"), format!("/api/rpc {body}")], "{what} arrives whole");
        site.f.sleep().await;
    }
}

#[tokio::test]
async fn a_live_query_that_never_arrives_is_let_go() {
    let site = Site::asleep().await;
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    let never = Body::from_stream(futures_util::stream::pending::<Result<&str, std::convert::Infallible>>());
    let response = site.stream("POST", "/api/rpc", JSON, LISTEN.len(), never).await;
    assert_eq!(response.status(), StatusCode::REQUEST_TIMEOUT);
    assert!(started.elapsed() < Duration::from_secs(11), "{:?}", started.elapsed());
    assert!(site.seen().is_empty() && site.f.cloud.commands().is_empty());
}

#[tokio::test]
async fn an_answer_on_its_way_keeps_it_awake() {
    let site = Site::asleep().await;
    let mut answer = site.send("GET", "/slow", JSON, "").await.into_body().into_data_stream();
    assert_eq!(futures_util::StreamExt::next(&mut answer).await.unwrap().unwrap(), "part");
    site.f.cloud.commands();
    site.f.clock.pass(3 * IDLE);
    assert!(site.f.rest().await.is_empty());
    site.release.notify_one();
    while futures_util::StreamExt::next(&mut answer).await.is_some() {}
    drop(answer);
    assert!(site.f.rest().await.is_empty(), "its idle time starts now");
    site.f.sleep().await;
}

#[tokio::test]
async fn while_fly_is_down_people_see_a_page_that_retries_and_programs_get_a_retry_time() {
    let site = Site::asleep().await;
    site.f.cloud.commands_down(true);
    tokio::time::pause();
    let started = tokio::time::Instant::now();
    assert_eq!(site.send("GET", "/", PAGE, "").await.headers()["refresh"], "1");
    let page = site.send("GET", "/", PAGE, "").await;
    assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    assert_eq!(page.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(page.headers()["refresh"], "3");
    assert_eq!(page.headers()["x-krnl-asleep"], "1");
    let page = String::from_utf8(to_bytes(page.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap();
    assert!(page.contains("Still waking") && page.contains("Back to your workspaces"), "{page}");
    // It does not go back to the quick page, which asks every second, until a wake has worked.
    assert_eq!(site.send("GET", "/", PAGE, "").await.headers()["refresh"], "3");
    let call = site.send("POST", "/api/mcp", JSON, "{}").await;
    assert_eq!(
        (call.status(), &call.headers()["retry-after"]),
        (StatusCode::SERVICE_UNAVAILABLE, &"5".parse().unwrap())
    );
    // The button on the dashboard says the same, before it signs anybody in.
    let open = site.f.request(&site.f.owner, Method::POST, "open", Value::Null, HOST).await;
    assert_eq!(
        (open.status(), &open.headers()["x-krnl-asleep"]),
        (StatusCode::SERVICE_UNAVAILABLE, &"1".parse().unwrap())
    );
    assert!(site.seen().is_empty(), "nothing was sent that a retry would send twice");
    tokio::time::resume();
    site.f.cloud.commands_down(false);
    assert_eq!(site.send("POST", "/api/mcp", JSON, "{}").await.status(), StatusCode::OK);
}

#[tokio::test]
async fn a_trial_that_does_not_answer_is_looked_at_and_started() {
    let site = Site::asleep().await;
    assert_eq!(site.send("GET", "/", JSON, "").await.status(), StatusCode::OK);
    site.f.cloud.commands();
    // Fly put it down without our knowing.
    site.f.cloud.exit_machine();
    site.answer_at("127.0.0.1:1".parse().unwrap());
    assert_eq!(site.send("GET", "/", PAGE, "").await.status(), StatusCode::BAD_GATEWAY);
    while site.f.resource("sleep_step").is_none() {
        tokio::task::yield_now().await;
    }
    site.answer_at(site.core.address);
    assert_eq!(site.send("GET", "/", JSON, "").await.status(), StatusCode::OK);
    assert_eq!(site.f.cloud.commands(), ["start"]);
}
