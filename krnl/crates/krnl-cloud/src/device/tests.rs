//! The desktop app's sign-in, end to end: the app's own client (krnl-api `cloud_device::client`) against
//! this dashboard and gateway on a local socket, with a stand-in WorkOS, in front of real `krnl-api` cores
//! in WorkOS mode (gateway/tests.rs `Cloud`).

use std::net::SocketAddr;
use std::sync::atomic::AtomicI64;
use std::time::Duration;

use krnl_api::cloud_device::client::{Client, DeviceKey, Net, Refused, Signed};
use krnl_api::cloud_device::PROOF_HEADER;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::gateway_tests::{json_body, json_post, Cloud, ALICE, ALPHA, BRAVO};
use super::*;

/// Every `https://<host>` goes to the gateway's socket, naming `<host>`, as DNS and TLS would.
struct ToGateway(SocketAddr);

impl Net for ToGateway {
    fn route(&self, url: &Url) -> (Url, Option<String>) {
        let mut to = Url::parse(&format!("http://{}", self.0)).unwrap();
        to.set_path(url.path());
        to.set_query(url.query());
        (to, url.host_str().map(str::to_owned))
    }
}

/// The browser's last step: it follows the dashboard's redirect to the app's loopback address.
async fn browser_get(url: &str) -> String {
    let url = Url::parse(url).unwrap();
    let mut socket = tokio::net::TcpStream::connect((url.host_str().unwrap(), url.port().unwrap())).await.unwrap();
    let target = format!("{}?{}", url.path(), url.query().unwrap_or_default());
    socket.write_all(format!("GET {target} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n").as_bytes()).await.unwrap();
    let mut out = String::new();
    socket.read_to_string(&mut out).await.unwrap();
    out
}

fn form_post(path: &str, origin: Option<&str>, body: String) -> Request {
    let mut req = Request::builder()
        .method(Method::POST)
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    if let Some(origin) = origin {
        req = req.header(header::ORIGIN, origin);
    }
    req.body(Body::from(body)).unwrap()
}

async fn device_flow(mut started: Response) -> Flow {
    let url = provider_url(&mut started, "Continue to sign in").await;
    Harness::read_flow(&started, url.as_str(), false)
}

struct SignIn {
    client: Client,
    key: DeviceKey,
    signed: Signed,
}

/// The person chooses Sign in to KRNL Cloud in the app, continues in the browser and signs in to WorkOS as
/// `user`.
async fn sign_in(cloud: &Cloud, user: &str) -> SignIn {
    sign_in_with_clock(cloud, user, Arc::new(AtomicI64::new(0))).await
}

/// `sign_in`, from a computer whose clock is `clock` seconds from the dashboard's.
async fn sign_in_with_clock(cloud: &Cloud, user: &str, clock: Arc<AtomicI64>) -> SignIn {
    sign_in_at(&cloud.h, cloud.gateway.address, user, clock).await
}

pub(super) async fn team_token(h: &Harness, address: SocketAddr, user: &str, workspace: &str) -> String {
    let SignIn { client, key, signed } = sign_in_at(h, address, user, Arc::new(AtomicI64::new(0))).await;
    client.workspace_token(&signed.grant, &key, workspace).await.unwrap().token
}

async fn sign_in_at(h: &Harness, address: SocketAddr, user: &str, clock: Arc<AtomicI64>) -> SignIn {
    let client =
        Client::with_net("https://app.krnlcloud.test", Arc::new(ToGateway(address))).unwrap().with_clock(clock);
    // The app checks the dashboard is there before it sends the browser anywhere.
    client.reachable().await.unwrap();
    let pending = client.begin("Test Mac").await.unwrap();
    let authorize = pending.authorize_url.clone();
    // The page names the device and asks before anything else happens.
    let page = h.request(get_request(&format!("{}?{}", authorize.path(), authorize.query().unwrap()), None)).await;
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.headers()[header::REFERRER_POLICY], "same-origin");
    assert_eq!(page.headers()[header::CONTENT_SECURITY_POLICY], FORM_POLICY);
    let html = read_body(page).await;
    assert!(html.contains("Test Mac") && html.contains("Continue to sign in"), "{html}");
    let started = h.request(form_post(authorize.path(), Some(ORIGIN), authorize.query().unwrap().to_owned())).await;
    let flow = device_flow(started).await;
    let code = h.workos.code(&flow, user, |_| {});
    let back = h.request(flow.callback(&code)).await;
    assert_eq!(back.status(), StatusCode::SEE_OTHER);
    // No browser session is made for the app's sign-in.
    assert!(back
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .all(|c| !c.to_str().unwrap().starts_with(&format!("{SESSION_COOKIE}="))));
    let to_app = back.headers()[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to_app.starts_with("http://127.0.0.1:"), "{to_app}");
    let key = DeviceKey::generate().unwrap();
    let pkcs8 = key.pkcs8().to_vec();
    let finishing = {
        let client = client.clone();
        tokio::spawn(async move {
            let key = DeviceKey::from_pkcs8(&pkcs8).unwrap();
            client.finish(pending, &key, Duration::from_secs(10)).await
        })
    };
    assert!(browser_get(&to_app).await.contains("Return to KRNL OS to finish signing in"));
    let signed = finishing.await.unwrap().unwrap();
    assert!(signed.grant.starts_with("krnlcd1."));
    assert_eq!(signed.email, EMAIL);
    SignIn { client, key, signed }
}

#[test]
fn a_large_workspace_token_still_fits_an_existing_desktop_client() {
    let h = Harness::new();
    let sealed = device::Sealed {
        g: "grant".into(),
        w: Uuid::new_v4().to_string(),
        n: 1,
        revision: 0,
        e: ACCESS_UNTIL,
        t: "a".repeat(2700),
        profile: Some("b".repeat(500)),
    };
    let token = device::seal(&h.state, sealed).unwrap();
    assert!(krnl_api::remote_auth::check_token_syntax(&token, "the workspace token").is_ok());
    let previous = device::open(&h.state, &token).unwrap();
    assert!(previous.profile.is_none());
    assert_eq!(previous.t.len(), 2700);
}

fn rpc_with(host: &str, token: &str) -> Request {
    let mut req = json_post(
        host,
        "/api/rpc",
        &format!("https://{host}"),
        json!({"calls": [{"kind": "query", "path": "users:me", "args": {}}]}),
    );
    req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
    req
}

#[tokio::test]
async fn the_app_signs_in_lists_its_workspaces_and_reaches_one_core_through_the_gateway() {
    let cloud = Cloud::start().await;
    let SignIn { client, key, signed } = sign_in(&cloud, ALICE).await;
    let listing = client.workspaces(&signed.grant, &key).await.unwrap();
    assert_eq!(listing.dashboard, ORIGIN);
    assert_eq!(listing.email, EMAIL);
    let alpha = listing.workspaces.iter().find(|w| w.id == cloud.alpha_id).unwrap();
    assert_eq!(alpha.origin.as_deref(), Some("https://alpha.krnlcloud.test"));
    assert_eq!(listing.workspaces.len(), 2);
    // No WorkOS refresh was needed to list them.
    assert_eq!(cloud.h.workos.refreshes.load(Ordering::SeqCst), 0);

    cloud.h.workos.allow_refresh(REFRESH, ALICE, SID, ACCESS_UNTIL, "device-rotated-1");
    let token = client.workspace_token(&signed.grant, &key, &cloud.alpha_id).await.unwrap();
    assert_eq!(token.origin, format!("https://{ALPHA}"));
    assert!(token.expires_at <= now() + 600 && token.expires_at > now());
    // The app never holds a WorkOS token: the workspace token is sealed for the gateway. The whole of it is looked
    // for, as the three letters each one starts with turn up in sealed text by chance.
    let held = device::open(&cloud.h.state, &token.token).unwrap().t;
    assert!(held.starts_with("eyJ") && !token.token.contains(&held));

    let answer = cloud.gateway.send(rpc_with(ALPHA, &token.token)).await;
    assert_eq!(answer.status(), StatusCode::OK);
    assert_eq!(answer.headers()["x-test-core"], ALPHA);
    let answer = json_body(answer).await;
    assert_eq!(answer["results"][0]["status"], "success", "{answer}");
    // Bound to its workspace's host, and to the gateway's own seal.
    let other = cloud.gateway.send(rpc_with(BRAVO, &token.token)).await;
    assert_eq!(other.status(), StatusCode::UNAUTHORIZED);
    assert!(!other.headers().contains_key("x-test-core"));
    let mut forged = token.token.clone();
    let last = forged.pop().unwrap();
    forged.push(if last == 'A' { 'B' } else { 'A' });
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &forged)).await.status(), StatusCode::UNAUTHORIZED);

    // A new route generation (a suspend and resume) needs a new token.
    cloud.h.conn().execute("UPDATE workspaces SET generation = 2 WHERE id = ?1", [&cloud.alpha_id]).unwrap();
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::UNAUTHORIZED);
    cloud.h.conn().execute("UPDATE workspaces SET generation = 1 WHERE id = ?1", [&cloud.alpha_id]).unwrap();
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::OK);

    // The owner sees the app on the dashboard and signs it out there: its token stops at once.
    let dashboard = cloud.h.dashboard(&cloud.alice).await;
    assert!(dashboard.contains("Signed-in apps") && dashboard.contains("Test Mac"), "{dashboard}");
    let revoke = format!("/devices/{}/revoke", signed.grant_id);
    let body = format!("csrf_token={}", csrf(&dashboard));
    let mut req = form_post(&revoke, Some(ORIGIN), body);
    req.headers_mut().insert(header::COOKIE, cloud.alice.parse().unwrap());
    assert_eq!(cloud.h.request(req).await.status(), StatusCode::SEE_OTHER);
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::UNAUTHORIZED);
    let refused = client.workspaces(&signed.grant, &key).await.unwrap_err();
    assert!(refused.is::<Refused>(), "{refused:#}");
    assert!(!cloud.h.dashboard(&cloud.alice).await.contains("Test Mac"));
}

#[test]
fn two_apps_of_one_name_and_day_are_told_apart() {
    let app = |id: &str, created| (id.to_owned(), "KRNL OS desktop on macOS".to_owned(), created, created + 60);
    let html = crate::device::section(&[app("one", 1_798_000_000), app("two", 1_798_003_600)], "");
    let facts: Vec<_> = html.split(r#"id="app-"#).skip(1).map(|rest| rest.split("</div>").next().unwrap()).collect();
    assert_eq!(
        facts,
        [
            r#"one">Signed in 23 December 2026, 04:26 UTC · Last used 23 December 2026, 04:27 UTC"#,
            r#"two">Signed in 23 December 2026, 05:26 UTC · Last used 23 December 2026, 05:27 UTC"#,
        ]
    );
    // A screen reader hears the same times with each button.
    assert!(html.contains(r#"aria-describedby="app-one""#) && html.contains(r#"aria-describedby="app-two""#), "{html}");
}

#[tokio::test]
async fn a_grant_works_only_with_its_key_and_a_fresh_proof() {
    let cloud = Cloud::start().await;
    let SignIn { client, key, signed } = sign_in(&cloud, ALICE).await;
    let other = DeviceKey::generate().unwrap();
    assert!(client.workspaces(&signed.grant, &other).await.unwrap_err().is::<Refused>());
    let path = krnl_api::cloud_device::WORKSPACES;
    let request = |proof: Option<String>| {
        let mut req = get_request(path, None);
        req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {}", signed.grant).parse().unwrap());
        if let Some(proof) = proof {
            req.headers_mut().insert(PROOF_HEADER, proof.parse().unwrap());
        }
        req
    };
    assert_eq!(cloud.h.request(request(None)).await.status(), StatusCode::UNAUTHORIZED);
    let stale = key.proof_at("GET", path, &signed.grant, now() - 600).unwrap();
    assert_eq!(cloud.h.request(request(Some(stale))).await.status(), StatusCode::UNAUTHORIZED);
    let wrong_path = key.proof("GET", "/api/device/signout", &signed.grant).unwrap();
    assert_eq!(cloud.h.request(request(Some(wrong_path))).await.status(), StatusCode::UNAUTHORIZED);
    let good = key.proof("GET", path, &signed.grant).unwrap();
    assert_eq!(cloud.h.request(request(Some(good))).await.status(), StatusCode::OK);
    // Signing out ends the grant, and the sealed WorkOS refresh token goes with it.
    client.sign_out(&signed.grant, &key).await.unwrap();
    assert!(client.workspaces(&signed.grant, &key).await.unwrap_err().is::<Refused>());
    let kept: Vec<u8> = cloud
        .h
        .conn()
        .query_row("SELECT refresh_ciphertext FROM device_grants WHERE id = ?1", [&signed.grant_id], |r| r.get(0))
        .unwrap();
    assert!(kept.is_empty());

    // A grant that ended long ago goes at the next sign-in; a recent one stays for the owner to see.
    let conn = cloud.h.conn();
    conn.execute(
        "UPDATE device_grants SET revoked_at = ?2 WHERE id = ?1",
        params![signed.grant_id, now() - 100 * 86400],
    )
    .unwrap();
    let again = sign_in(&cloud, ALICE).await;
    let ids: Vec<String> = conn
        .prepare("SELECT id FROM device_grants")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(ids, vec![again.signed.grant_id]);
}

#[tokio::test]
async fn a_code_is_used_once_and_only_with_its_verifier_and_redirect() {
    let cloud = Cloud::start().await;
    let client = Client::with_net("https://app.krnlcloud.test", Arc::new(ToGateway(cloud.gateway.address))).unwrap();
    let pending = client.begin("Test Mac").await.unwrap();
    let authorize = pending.authorize_url.clone();
    let args: HashMap<_, _> = authorize.query_pairs().into_owned().collect();
    let started =
        cloud.h.request(form_post(authorize.path(), Some(ORIGIN), authorize.query().unwrap().to_owned())).await;
    let flow = device_flow(started).await;
    let code = cloud.h.workos.code(&flow, ALICE, |_| {});
    let back = cloud.h.request(flow.callback(&code)).await;
    let to_app = Url::parse(back.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    let app_code = to_app.query_pairs().find(|(k, _)| k == "code").unwrap().1.into_owned();
    assert_eq!(to_app.query_pairs().find(|(k, _)| k == "state").unwrap().1, args["state"]);
    let key = DeviceKey::generate().unwrap();
    let exchange = |verifier: &str, redirect: &str| {
        let body = json!({
            "code": app_code, "code_verifier": verifier, "redirect_uri": redirect, "device_key": key.public(),
        });
        let mut req = json_post(HOST, krnl_api::cloud_device::TOKEN, ORIGIN, body);
        let proof = key.proof("POST", krnl_api::cloud_device::TOKEN, &app_code).unwrap();
        req.headers_mut().insert(PROOF_HEADER, proof.parse().unwrap());
        req
    };
    // A wrong verifier uses the code up.
    let wrong = cloud.h.request(exchange(&random_token(), &args["redirect_uri"])).await;
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
    let codes: i64 = cloud.h.conn().query_row("SELECT count(*) FROM device_codes", [], |r| r.get(0)).unwrap();
    assert_eq!(codes, 0);
    let grants: i64 = cloud.h.conn().query_row("SELECT count(*) FROM device_grants", [], |r| r.get(0)).unwrap();
    assert_eq!(grants, 0);
    drop(pending);
}

#[tokio::test]
async fn the_device_name_is_escaped_and_cannot_choose_the_sign_in_destination() {
    let h = Harness::new();
    let client = Client::new(ORIGIN).unwrap();
    let mut url = client.begin(r#"Mac "><a href='https://evil.test'>A&B</a>"#).await.unwrap().authorize_url;
    url.query_pairs_mut().append_pair("url", "https://evil.test").append_pair("return_to", "https://evil.test");
    let query = url.query().unwrap();
    let page = h.request(get_request(&format!("{}?{query}", url.path()), None)).await;
    let html = read_body(page).await;
    assert!(!html.contains("<a href='https://evil.test'"));
    assert!(html.contains("Mac &quot;&gt;&lt;a href=&#39;https://evil.test&#39;&gt;A&amp;B&lt;/a&gt;"));
    let mut started = h.request(form_post(url.path(), Some(ORIGIN), query.to_owned())).await;
    let target = provider_url(&mut started, "Continue to sign in").await;
    assert!(!target.as_str().contains("evil.test"));
    let flow = Harness::read_flow(&started, target.as_str(), false);
    assert_ne!(flow.state, url.query_pairs().find(|(name, _)| name == "state").unwrap().1);
}

#[tokio::test]
async fn the_authorize_page_takes_only_a_loopback_redirect_and_its_own_form() {
    let h = Harness::new();
    let client = Client::new(ORIGIN).unwrap();
    let pending = client.begin("Test Mac").await.unwrap();
    let path = pending.authorize_url.path();
    let fields: HashMap<_, _> = pending.authorize_url.query_pairs().into_owned().collect();
    for (name, value) in [
        ("redirect_uri", None),
        ("redirect_uri", Some("https://evil.test/callback")),
        ("state", None),
        ("state", Some("short")),
        ("code_challenge", None),
        ("code_challenge", Some("short")),
        ("code_challenge_method", None),
        ("code_challenge_method", Some("plain")),
    ] {
        let mut bad = fields.clone();
        if let Some(value) = value {
            bad.insert(name.into(), value.into());
        } else {
            bad.remove(name);
        }
        let form = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(&bad).finish();
        let page = h.request(get_request(&format!("{path}?{form}"), None)).await;
        assert_eq!(page.status(), StatusCode::BAD_REQUEST, "{name}");
        let post = h.request(form_post(path, Some(ORIGIN), form)).await;
        assert_eq!(post.status(), StatusCode::BAD_REQUEST, "{name}");
        assert!(!post.headers().contains_key(header::SET_COOKIE));
    }
    let form = pending.authorize_url.query().unwrap().to_owned();
    assert_eq!(h.request(form_post(path, None, form.clone())).await.status(), StatusCode::FORBIDDEN);
    let cross = h.request(form_post(path, Some("https://evil.test"), form.clone())).await;
    assert_eq!(cross.status(), StatusCode::FORBIDDEN);
    let flows: i64 = h
        .conn()
        .query_row("SELECT count(*) FROM auth_flows WHERE device_request IS NOT NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(flows, 0);
}

#[tokio::test]
async fn a_refused_workos_refresh_ends_the_grant_and_a_team_token_needs_its_organisation() {
    const ORG: &str = "org_alpha";
    let cloud = Cloud::start_with_team(Some(ORG)).await;
    let SignIn { client, key, signed } = sign_in(&cloud, ALICE).await;
    // A token for another organisation opens nothing; the rotated refresh token is kept.
    let mut claims = FakeWorkos::claims(ALICE, SID, ACCESS_UNTIL);
    claims["org_id"] = json!("org_other");
    cloud.h.workos.allow_refresh_with_claims(REFRESH, claims, ALICE, Some(ORG), "device-rotated-other");
    let denied = client.workspace_token(&signed.grant, &key, &cloud.alpha_id).await.unwrap_err();
    assert!(!denied.is::<Refused>(), "{denied:#}");
    let mut claims = FakeWorkos::claims(ALICE, SID, ACCESS_UNTIL);
    claims["org_id"] = json!(ORG);
    claims["role"] = json!("admin");
    cloud.h.workos.allow_refresh_with_claims("device-rotated-other", claims, ALICE, Some(ORG), "device-rotated-team");
    let token = client.workspace_token(&signed.grant, &key, &cloud.alpha_id).await.unwrap();
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::OK);
    // WorkOS refuses the next refresh: the grant ends, and so does its token.
    cloud.h.workos.revoke();
    let refused = client.workspace_token(&signed.grant, &key, &cloud.bravo_id).await.unwrap_err();
    assert!(refused.is::<Refused>(), "{refused:#}");
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::UNAUTHORIZED);
    assert!(client.workspaces(&signed.grant, &key).await.unwrap_err().is::<Refused>());
}

#[tokio::test]
async fn a_clock_off_by_minutes_signs_in_and_keeps_its_grant() {
    let cloud = Cloud::start().await;
    // This computer's clock is ten minutes behind: every first proof is outside the window.
    let clock = Arc::new(AtomicI64::new(-600));
    let SignIn { client, key, signed } = sign_in_with_clock(&cloud, ALICE, clock.clone()).await;
    // The code was not used up by the proof refused for its time, and the client learnt the dashboard's clock.
    assert!(clock.load(Ordering::SeqCst).abs() <= 5, "{}", clock.load(Ordering::SeqCst));
    clock.store(-600, Ordering::SeqCst);
    let listing = client.workspaces(&signed.grant, &key).await.unwrap();
    assert_eq!(listing.workspaces.len(), 2);
    // The name kept is the one the person approved in the browser.
    let name: String = cloud
        .h
        .conn()
        .query_row("SELECT device_name FROM device_grants WHERE id = ?1", [&signed.grant_id], |r| r.get(0))
        .unwrap();
    assert_eq!(name, "Test Mac");

    // A good signature at the wrong time is answered with the clock, and is not a sign-out.
    let path = krnl_api::cloud_device::WORKSPACES;
    let request = |proof: String| {
        let mut req = get_request(path, None);
        req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {}", signed.grant).parse().unwrap());
        req.headers_mut().insert(PROOF_HEADER, proof.parse().unwrap());
        req
    };
    let skewed = cloud.h.request(request(key.proof_at("GET", path, &signed.grant, now() - 600).unwrap())).await;
    assert_eq!(skewed.status(), StatusCode::UNAUTHORIZED);
    let body: Value = serde_json::from_str(&read_body(skewed).await).unwrap();
    assert_eq!(body["error"], krnl_api::cloud_device::PROOF_CLOCK_ERROR);
    assert!((body["now"].as_i64().unwrap() - now()).abs() <= 5);
    // Another key's proof says nothing about the clock.
    let other = DeviceKey::generate().unwrap();
    let forged = cloud.h.request(request(other.proof_at("GET", path, &signed.grant, now() - 600).unwrap())).await;
    assert_eq!(forged.status(), StatusCode::UNAUTHORIZED);
    assert!(!read_body(forged).await.contains("now"));
    // The grant was never ended by any of it.
    let revoked: Option<i64> = cloud
        .h
        .conn()
        .query_row("SELECT revoked_at FROM device_grants WHERE id = ?1", [&signed.grant_id], |r| r.get(0))
        .unwrap();
    assert_eq!(revoked, None);
}

#[tokio::test]
async fn the_app_is_given_every_workspace_and_whether_each_has_a_billing_portal() {
    let cloud = Cloud::start().await;
    let SignIn { client, key, signed } = sign_in(&cloud, ALICE).await;
    let conn = cloud.h.conn();
    for i in 0..(db::WORKSPACE_PAGE_SIZE + 3) {
        conn.execute_batch("CREATE TEMP TABLE copy AS SELECT * FROM workspaces LIMIT 0").unwrap();
        conn.execute("INSERT INTO copy SELECT * FROM workspaces WHERE id = ?1", [&cloud.bravo_id]).unwrap();
        conn.execute(
            "UPDATE copy SET id = ?1, slug = ?2, created_at = created_at - ?3",
            params![Uuid::new_v4().to_string(), format!("extra-{i}"), i as i64 + 1],
        )
        .unwrap();
        conn.execute_batch("INSERT INTO workspaces SELECT * FROM copy; DROP TABLE copy").unwrap();
    }
    let listing = client.workspaces(&signed.grant, &key).await.unwrap();
    assert_eq!(listing.workspaces.len(), db::WORKSPACE_PAGE_SIZE + 5);
    let ids: std::collections::HashSet<_> = listing.workspaces.iter().map(|w| w.id.clone()).collect();
    assert_eq!(ids.len(), listing.workspaces.len());
    // No billing is set up on this dashboard: no workspace offers a portal.
    assert!(listing.workspaces.iter().all(|w| !w.billing_portal));
}

#[tokio::test]
async fn the_desktop_can_open_a_joined_team_only_while_admitted() {
    let cloud = Cloud::start_with_team(Some("org_alpha")).await;
    let user = "user_bob";
    let SignIn { client, key, signed } = sign_in(&cloud, user).await;
    let conn = cloud.h.conn();
    let account = db::ensure_account(&conn, user, None, AUTH_TIME).unwrap();
    conn.execute(
        "INSERT INTO cloud_people(id,workspace,email,role,account,expires,state,revision,confirmed_until)
         VALUES('joined',?,'bob@example.test','guest',?,0,'active',1,?)",
        params![cloud.alpha_id, account, ACCESS_UNTIL],
    )
    .unwrap();
    let listing = client.workspaces(&signed.grant, &key).await.unwrap();
    assert_eq!(listing.workspaces.len(), 1);
    assert_eq!(listing.workspaces[0].id, cloud.alpha_id);
    let mut claims = FakeWorkos::claims(user, SID, ACCESS_UNTIL);
    claims["org_id"] = json!("org_alpha");
    claims["role"] = json!("member");
    cloud.h.workos.allow_refresh_with_claims(REFRESH, claims, user, Some("org_alpha"), "rotated");
    let token = client.workspace_token(&signed.grant, &key, &cloud.alpha_id).await.unwrap();
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::OK);
    conn.execute("UPDATE cloud_people SET state='removing',revision=2", []).unwrap();
    assert_eq!(cloud.gateway.send(rpc_with(ALPHA, &token.token)).await.status(), StatusCode::UNAUTHORIZED);
    assert!(client.workspaces(&signed.grant, &key).await.unwrap().workspaces.is_empty());
    assert!(client.workspace_token(&signed.grant, &key, &cloud.alpha_id).await.is_err());
}
