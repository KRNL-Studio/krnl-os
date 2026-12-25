use std::convert::Infallible;

use axum::body::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use krnl_api::remote_auth::{RemoteAuth, WorkosConfig};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

use super::*;

pub(crate) const ALPHA: &str = "alpha.krnlcloud.test";
pub(crate) const BRAVO: &str = "bravo.krnlcloud.test";
pub(crate) const ALICE: &str = "user_alice";
/// Where the gateway names the caller to the core. Written out, because running gateways and cores agree on it.
const CALLER: &str = "x-original-caller";
const ADMIN: &str = "synthetic-core-admin-token-with-sufficient-length";

pub(crate) struct Server {
    pub(crate) address: SocketAddr,
    requests: Arc<AtomicUsize>,
    task: JoinHandle<()>,
}

impl Server {
    pub(crate) async fn start(router: Router) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let request_count = requests.clone();
        let router = router.layer(middleware::from_fn(move |req: Request, next: Next| {
            request_count.fetch_add(1, Ordering::SeqCst);
            next.run(req)
        }));
        let task = tokio::spawn(async move {
            axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
        });
        Self { address, requests, task }
    }

    pub(crate) async fn send(&self, request: Request) -> axum::http::Response<Incoming> {
        let socket = TcpStream::connect(self.address).await.unwrap();
        let (mut sender, conn) = http1::handshake(TokioIo::new(socket)).await.unwrap();
        tokio::spawn(conn);
        timeout(Duration::from_secs(10), sender.send_request(request)).await.unwrap().unwrap()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(crate) struct Cloud {
    pub(crate) h: Harness,
    pub(crate) gateway: Server,
    alpha: Server,
    bravo: Server,
    _jwks: Server,
    pub(crate) alice: String,
    pub(crate) alpha_id: String,
    pub(crate) bravo_id: String,
    first_upload_bytes: Arc<Notify>,
}

impl Cloud {
    pub(crate) async fn start() -> Self {
        Self::start_with_team(None).await
    }

    pub(crate) async fn start_with_team(org: Option<&str>) -> Self {
        let h = Harness::new();
        let keyset = h.workos.jwks();
        let jwks = Server::start(Router::new().route("/jwks", get(move || async move { keyset }))).await;
        let mut cores = Vec::new();
        let first_upload_bytes = Arc::new(Notify::new());
        for host in [ALPHA, BRAVO] {
            let mut config = WorkosConfig::new(format!("http://{}/jwks", jwks.address).parse().unwrap(), ISSUER);
            if let Some(org) = org.filter(|_| host == ALPHA) {
                config.org_id = Some(org.into());
                config.admin_roles = vec!["admin".into()];
            } else {
                // Both Solo cores bind the same subject, with separate sessions and handoffs.
                config.subject = Some(ALICE.into());
            }
            let store = krnl_store::Store::open_for_test(&h._dir.path().join(format!("{host}.db")), &[7; 32]).unwrap();
            let mut app = krnl_api::App::new(
                store,
                krnl_api::rpc::Identity { token_identifier: ALICE.into(), name: "Alice".into(), email: "".into() },
                None,
            );
            app.install_remote_auth(RemoteAuth::workos(config, Some(ADMIN)).unwrap());
            app.set_public_origin(format!("https://{host}").parse().unwrap());
            app.set_allowed_hosts(vec![host.into()]);
            app.set_session_origin(ORIGIN.into());
            let first_bytes = first_upload_bytes.clone();
            let routes = krnl_api::router(Arc::new(app))
                .route("/probe-headers", get(|headers: HeaderMap| async move { echo_headers(headers) }))
                .route("/probe-upload", post(move |req: Request| echo_upload(req, first_bytes)))
                .layer(middleware::from_fn(move |req: Request, next: Next| async move {
                    let named = req.headers().iter().filter(|(name, _)| name.as_str().replace('_', "-") == CALLER);
                    let named: Vec<_> = named.map(|(name, value)| (name.clone(), value.clone())).collect();
                    let mut res = next.run(req).await;
                    res.headers_mut().insert("x-test-core", HeaderValue::from_static(host));
                    for (name, value) in named {
                        assert_eq!(name, CALLER);
                        res.headers_mut().append("x-test-caller", value);
                    }
                    res
                }));
            cores.push(Server::start(routes).await);
        }
        let [alpha, bravo] = cores.try_into().ok().unwrap();
        let alice = h.signin(ALICE).await;
        let page = h.dashboard(&alice).await;
        let alpha_id = seed(&h, &alice, csrf(&page), "alpha", "active", Some(alpha.address)).await;
        if let Some(org) = org {
            let conn = h.conn();
            conn.execute(
                "UPDATE workspaces SET plan = 'team', seats = 2, workos_org_id = ?2 WHERE id = ?1",
                params![alpha_id, org],
            )
            .unwrap();
            conn.execute(
                "UPDATE workspaces SET billing_access_until = ?2 WHERE id = ?1",
                params![alpha_id, ACCESS_UNTIL],
            )
            .unwrap();
            conn.execute(
                "UPDATE resources SET provision_step = 'complete', provision_generation = 1 WHERE workspace_id = ?1",
                [&alpha_id],
            )
            .unwrap();
        }
        let bravo_id = seed(&h, &alice, csrf(&page), "bravo", "active", Some(bravo.address)).await;
        let gateway = Server::start(h.app.clone()).await;
        Self { h, gateway, alpha, bravo, _jwks: jwks, alice, alpha_id, bravo_id, first_upload_bytes }
    }
}

#[tokio::test]
async fn team_handoff_requires_the_owner_and_a_token_for_the_bound_organisation() {
    const ORG: &str = "org_alpha";
    let cloud = Cloud::start_with_team(Some(ORG)).await;
    let path = format!("/workspaces/{}/open", cloud.alpha_id);
    let bob = cloud.h.signin("user_bob").await;
    let bob_dashboard = cloud.h.dashboard(&bob).await;
    let denied = post_request(&path, &bob, ORIGIN, Some(csrf(&bob_dashboard)), Value::Null);
    assert_eq!(cloud.gateway.send(denied).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(cloud.h.workos.refreshes.load(Ordering::SeqCst), 0);

    let dashboard = cloud.h.dashboard(&cloud.alice).await;
    assert!(dashboard.contains(&format!("href=\"{path}\">Open workspace")));
    let landing = cloud.gateway.send(get_request(&path, Some(&cloud.alice))).await;
    assert_eq!(landing.status(), StatusCode::OK);
    let issue = || post_request(&path, &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);

    let mut previous = REFRESH;
    for (claim, rotated) in [(Some("org_other"), "rotated-other"), (None, "rotated-no-org")] {
        let mut claims = FakeWorkos::claims(ALICE, SID, ACCESS_UNTIL);
        if let Some(org) = claim {
            claims["org_id"] = json!(org);
        }
        cloud.h.workos.allow_refresh_with_claims(previous, claims, ALICE, Some(ORG), rotated);
        let rejected = cloud.gateway.send(issue()).await;
        assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
        assert!(!rejected.headers().contains_key("x-test-core"));
        previous = rotated;
    }

    let mut claims = FakeWorkos::claims(ALICE, SID, ACCESS_UNTIL);
    claims["org_id"] = json!(ORG);
    claims["role"] = json!("admin");
    cloud.h.workos.allow_refresh_with_claims(previous, claims, ALICE, Some(ORG), "rotated-team");
    let issued = cloud.gateway.send(issue()).await;
    assert_eq!(issued.status(), StatusCode::OK);
    let issued = json_body(issued).await;
    assert_eq!(issued["origin"], format!("https://{ALPHA}"));
    let redeem = || json_post(ALPHA, "/auth/session", ORIGIN, json!({"handoff": issued["handoff"]}));
    let opened = cloud.gateway.send(redeem()).await;
    assert_eq!(opened.status(), StatusCode::OK);
    assert_eq!(opened.headers()["x-test-core"], ALPHA);
    issued_host_cookie(&opened.map(Body::new), "__Host-krnl_session", "SameSite=None");
    assert_eq!(cloud.gateway.send(redeem()).await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_team_refresh_ends_the_dashboard_session_only_for_a_terminal_rejection() {
    const ORG: &str = "org_alpha";
    let cloud = Cloud::start_with_team(Some(ORG)).await;
    let path = format!("/workspaces/{}/open", cloud.alpha_id);
    let dashboard = cloud.h.dashboard(&cloud.alice).await;
    let issue = || post_request(&path, &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);
    cloud.h.workos.allow_refresh_with_claims(REFRESH, Value::Null, ALICE, Some(ORG), "unused");

    for (failure, expected) in [
        (RefreshFailure::Workos(403, "organization_not_authorized"), StatusCode::FORBIDDEN),
        (RefreshFailure::Http(503), StatusCode::SERVICE_UNAVAILABLE),
    ] {
        cloud.h.workos.fail_next_refresh(failure);
        assert_eq!(cloud.gateway.send(issue()).await.status(), expected);
        assert!(cloud.h.dashboard(&cloud.alice).await.contains("Your workspaces"));
    }

    cloud.h.workos.fail_next_refresh(RefreshFailure::Workos(400, "invalid_grant"));
    assert_eq!(cloud.gateway.send(issue()).await.status(), StatusCode::UNAUTHORIZED);
    assert!(cloud.h.dashboard(&cloud.alice).await.contains("Sign in"));
    let sessions: i64 = cloud.h.conn().query_row("SELECT count(*) FROM dashboard_sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(sessions, 0);
}

async fn seed(h: &Harness, cookie: &str, csrf: &str, slug: &str, state: &str, addr: Option<SocketAddr>) -> String {
    let workspace = create(h, cookie, csrf, solo(slug, slug)).await;
    let id = workspace["id"].as_str().unwrap();
    let conn = h.conn();
    conn.execute("UPDATE workspaces SET slug = ?1, access_state = ?2 WHERE id = ?3", params![slug, state, id]).unwrap();
    if let Some(addr) = addr {
        conn.execute(
            "INSERT INTO resources (workspace_id, upstream_addr) VALUES (?1, ?2)",
            params![id, addr.to_string()],
        )
        .unwrap();
    }
    id.to_owned()
}

fn echo_headers(headers: HeaderMap) -> impl IntoResponse {
    let pairs: HashMap<_, _> = headers.iter().map(|(name, value)| (name.as_str(), value.to_str().unwrap())).collect();
    ([("fly-replay", "app=some-sibling"), ("connection", "x-hop-response"), ("x-hop-response", "gone")], Json(pairs))
        .into_response()
}

pub(crate) async fn echo_upload(req: Request, first_bytes: Arc<Notify>) -> Response {
    let mut incoming = req.into_body().into_data_stream();
    let Some(Ok(first)) = incoming.next().await else { return StatusCode::BAD_REQUEST.into_response() };
    first_bytes.notify_one();
    let stream = futures_util::stream::once(async move { Ok(first) }).chain(incoming);
    Body::from_stream(stream).into_response()
}

fn get_from(host: &str, path: &str) -> Request {
    Request::builder().uri(path).header(header::HOST, host).body(Body::empty()).unwrap()
}

pub(crate) fn json_post(host: &str, path: &str, origin: &str, body: Value) -> Request {
    Request::builder()
        .method(Method::POST)
        .uri(path)
        .header(header::HOST, host)
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

pub(crate) async fn json_body(response: axum::http::Response<Incoming>) -> Value {
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn a_workspace_host_health_check_reaches_its_own_core() {
    let cloud = Cloud::start().await;
    for host in [ALPHA, BRAVO] {
        let res = cloud.gateway.send(get_from(host, "/healthz")).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()["x-test-core"], host);
        let body = json_body(res).await;
        assert_eq!(body["ready"], true);
        assert_ne!(body["service"], "krnl-cloud");
    }
    let own = cloud.gateway.send(get_from(HOST, "/healthz")).await;
    assert!(!own.headers().contains_key("x-test-core"));
    assert_eq!(json_body(own).await["service"], "krnl-cloud");
}

#[tokio::test]
async fn hosts_route_only_to_their_own_core_and_reject_inactive_or_forged_names() {
    let cloud = Cloud::start().await;
    for host in [ALPHA, BRAVO] {
        let res = cloud.gateway.send(get_from(host, "/api/config")).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()["x-test-core"], host);
        assert_eq!(json_body(res).await["realtime"]["url"], format!("https://{host}"));
    }
    let page = cloud.h.dashboard(&cloud.alice).await;
    seed(&cloud.h, &cloud.alice, csrf(&page), "pending", "active", None).await;
    cloud
        .h
        .conn()
        .execute("UPDATE workspaces SET access_state = 'suspended' WHERE id = ?1", [&cloud.bravo_id])
        .unwrap();
    for host in [
        BRAVO,
        "missing.krnlcloud.test",
        "pending.krnlcloud.test",
        "alpha.krnlcloud.test.attacker.test",
        "alpha.krnlcloud.test.",
        "prefix.alpha.krnlcloud.test",
        "alpha.krnlcloud.test:443",
        "alpha@krnlcloud.test",
        "krnlcloud.test",
    ] {
        let res = cloud.gateway.send(get_from(host, "/api/config")).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{host}");
        assert!(!res.headers().contains_key("x-test-core"));
    }
    let requests = || cloud.alpha.requests.load(Ordering::SeqCst) + cloud.bravo.requests.load(Ordering::SeqCst);
    let before = requests();
    for (host, status) in [("krnlcloud.test", StatusCode::OK), ("www.krnlcloud.test", StatusCode::PERMANENT_REDIRECT)] {
        let res = cloud.gateway.send(get_from(host, "/pricing")).await;
        assert_eq!(res.status(), status);
        assert!(!res.headers().contains_key("x-test-core"));
    }
    assert_eq!(requests(), before);
    let mut forged = get_from(ALPHA, "/api/config");
    forged.headers_mut().append(header::HOST, HeaderValue::from_static(BRAVO));
    assert_eq!(cloud.gateway.send(forged).await.status(), StatusCode::NOT_FOUND);
    let forged = get_from(ALPHA, "http://bravo.krnlcloud.test/api/config");
    assert_eq!(cloud.gateway.send(forged).await.status(), StatusCode::NOT_FOUND);
    cloud.h.conn().execute("UPDATE workspaces SET billing_access_until = 1 WHERE id = ?1", [&cloud.alpha_id]).unwrap();
    let expired = cloud.gateway.send(get_from(ALPHA, "/api/config")).await;
    assert_eq!(expired.status(), StatusCode::NOT_FOUND);
    assert!(!expired.headers().contains_key("x-test-core"));
    let direct = cloud.bravo.send(get_from(ALPHA, "/api/config")).await;
    assert_eq!(direct.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn proxy_rebuilds_forwarding_headers_and_blocks_operator_routes() {
    let cloud = Cloud::start().await;
    let mut req = get_from(ALPHA, "/probe-headers");
    for (header, value) in [
        ("forwarded", "for=198.51.100.9"),
        ("x-forwarded-for", "198.51.100.9"),
        ("x-forwarded-host", BRAVO),
        ("x-forwarded-proto", "http"),
        ("x-forwarded-port", "42"),
        ("x-real-ip", "198.51.100.9"),
        ("fly-client-ip", "198.51.100.9"),
        ("cf-connecting-ip", "198.51.100.9"),
        ("x-krnl-verified-caller", "forged"),
        ("x-krnl-cloud-profile", "forged"),
        ("connection", "x-hop-request"),
        ("x-hop-request", "gone"),
        ("cookie", "__Host-krnl_cloud_session=dashboard; keep=value; __Host-krnl_cloud_flow=flow"),
    ] {
        req.headers_mut().insert(header, value.parse().unwrap());
    }
    let response = cloud.gateway.send(req).await;
    assert!(!response.headers().contains_key("fly-replay"));
    assert!(!response.headers().contains_key("x-hop-response"));
    let headers = json_body(response).await;
    assert_eq!(headers["host"], ALPHA);
    assert_eq!(headers["x-forwarded-host"], ALPHA);
    assert_eq!(headers["x-forwarded-proto"], "https");
    assert_eq!(headers["x-forwarded-for"], "127.0.0.1");
    assert_eq!(headers["cookie"], "keep=value");
    for name in [
        "forwarded",
        "x-forwarded-port",
        "x-real-ip",
        "fly-client-ip",
        "cf-connecting-ip",
        "x-hop-request",
        "x-krnl-verified-caller",
        "x-krnl-cloud-profile",
    ] {
        assert!(headers.get(name).is_none(), "{name}");
    }
    let admin_request = |path| {
        let mut req = get_from(ALPHA, path);
        req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {ADMIN}").parse().unwrap());
        req
    };
    let direct = cloud.alpha.send(admin_request("/api/admin/fence")).await;
    assert_eq!(direct.status(), StatusCode::OK);
    for path in [
        "/api/admin/fence",
        "/api/admin",
        "/api/admin/anything",
        "/api/%2e/admin/fence",
        "/?__path=admin%2Ffence",
        "/api/health?deep=1",
        "/healthz?deep=1",
        "/api/test/jobs",
        "/api/invites/redeem",
        "/auth/invite",
        "/webhooks/dodo",
        "/workspaces/example/checkout",
        "/workspaces/example/billing-portal",
    ] {
        let response = cloud.gateway.send(admin_request(path)).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        assert!(!response.headers().contains_key("x-test-core"));
    }
}

#[tokio::test]
async fn handoff_checks_live_ownership_origin_and_workspace_even_for_the_same_subject() {
    let cloud = Cloud::start().await;
    let path = format!("/workspaces/{}/open", cloud.alpha_id);
    let bob = cloud.h.signin("user_bob").await;
    let bob_dashboard = cloud.h.dashboard(&bob).await;
    let denied = post_request(&path, &bob, ORIGIN, Some(csrf(&bob_dashboard)), Value::Null);
    assert_eq!(cloud.gateway.send(denied).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(cloud.h.workos.refreshes.load(Ordering::SeqCst), 0);

    let dashboard = cloud.h.dashboard(&cloud.alice).await;
    assert!(dashboard.contains(&path));
    let res = cloud.gateway.send(get_request(&path, Some(&cloud.alice))).await;
    assert_eq!(res.status(), StatusCode::OK);
    let csp = res.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(csp.contains("script-src 'self'"));
    assert!(csp.ends_with(ALPHA));
    let fail_csrf = post_request(&path, &cloud.alice, ORIGIN, Some("wrong"), Value::Null);
    assert_eq!(cloud.gateway.send(fail_csrf).await.status(), StatusCode::FORBIDDEN);
    cloud.h.workos.allow_refresh(REFRESH, ALICE, SID, ACCESS_UNTIL, "synthetic-rotated-refresh");
    let issue = post_request(&path, &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);
    let issued = cloud.gateway.send(issue).await;
    assert_eq!(issued.status(), StatusCode::OK);
    assert_eq!(issued.headers()[header::CACHE_CONTROL], "no-store");
    let issued = json_body(issued).await;
    assert_eq!(issued["origin"], format!("https://{ALPHA}"));
    assert_eq!(issued.as_object().unwrap().len(), 2);
    assert_eq!(cloud.h.workos.refreshes.load(Ordering::SeqCst), 1);
    let forged = json!({"handoff":issued["handoff"], "email":"forged@example.test", "name":"Forged"});
    let attempt = json_post(ALPHA, "/auth/session", ORIGIN, forged);
    assert_eq!(cloud.gateway.send(attempt).await.status(), StatusCode::BAD_REQUEST);
    let redeemed = json!({"handoff": issued["handoff"]});
    for (host, origin) in [(BRAVO, ORIGIN), (ALPHA, "https://other.krnlcloud.test")] {
        let attempt = json_post(host, "/auth/session", origin, redeemed.clone());
        assert_eq!(cloud.gateway.send(attempt).await.status(), StatusCode::NOT_FOUND);
    }
    let (_, raw) =
        cloud.h.workos.answer(&FakeWorkos::claims(ALICE, SID, ACCESS_UNTIL), &FakeWorkos::profile(ALICE), REFRESH);
    let mut bearer = json_post(BRAVO, "/api/rpc", &format!("https://{BRAVO}"), json!({"calls": []}));
    let value = format!("Bearer {}", raw["access_token"].as_str().unwrap()).parse().unwrap();
    bearer.headers_mut().insert(header::AUTHORIZATION, value);
    let response = cloud.gateway.send(bearer).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(!response.headers().contains_key("x-test-core"));
    let raw = json_post(BRAVO, "/auth/session", ORIGIN, json!({"token": raw["access_token"]}));
    assert_eq!(cloud.gateway.send(raw).await.status(), StatusCode::BAD_REQUEST);
    let pass = krnl_api::realtime::pass(&[9; 32], None, &[], None);
    let mut broadcast = json_post(BRAVO, "/realtime/v1/api/broadcast", ORIGIN, json!({}));
    let value = format!("Bearer {}", pass["pass"]["token"].as_str().unwrap()).parse().unwrap();
    broadcast.headers_mut().insert(header::AUTHORIZATION, value);
    let response = cloud.gateway.send(broadcast).await;
    assert_eq!(response.headers()["x-test-core"], BRAVO);
    let preflight = Request::builder()
        .method(Method::OPTIONS)
        .uri("/auth/session")
        .header(header::HOST, ALPHA)
        .header(header::ORIGIN, ORIGIN)
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
        .body(Body::empty())
        .unwrap();
    let preflight = cloud.gateway.send(preflight).await;
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], ORIGIN);
    assert_eq!(preflight.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
    let finish = || json_post(ALPHA, "/auth/session", ORIGIN, redeemed.clone());
    let done = cloud.gateway.send(finish()).await;
    assert_eq!(done.status(), StatusCode::OK);
    assert_eq!(done.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], ORIGIN);
    assert_eq!(done.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
    let session = issued_host_cookie(&done.map(Body::new), "__Host-krnl_session", "SameSite=None");
    assert_eq!(cloud.gateway.send(finish()).await.status(), StatusCode::NOT_FOUND);

    let token = |host| {
        let mut req = json_post(host, "/api/auth/token", &format!("https://{host}"), json!({}));
        req.headers_mut().insert(header::COOKIE, session.parse().unwrap());
        req
    };
    let alpha_token = cloud.gateway.send(token(ALPHA)).await;
    assert_eq!(alpha_token.status(), StatusCode::OK);
    let access = json_body(alpha_token).await["accessToken"].as_str().unwrap().to_owned();
    assert_eq!(cloud.gateway.send(token(BRAVO)).await.status(), StatusCode::UNAUTHORIZED);
    for (host, status) in [(ALPHA, StatusCode::OK), (BRAVO, StatusCode::UNAUTHORIZED)] {
        let mut req = json_post(host, "/api/rpc", &format!("https://{host}"), json!({ "calls": [] }));
        req.headers_mut().insert(header::AUTHORIZATION, format!("Bearer {access}").parse().unwrap());
        assert_eq!(cloud.gateway.send(req).await.status(), status);
    }
    let sign_in = cloud.gateway.send(get_from(ALPHA, "/auth/sign-in")).await;
    assert_eq!(sign_in.headers()[header::LOCATION], format!("{ORIGIN}{path}"));

    cloud.h.workos.allow_refresh("synthetic-rotated-refresh", ALICE, SID, ACCESS_UNTIL, "synthetic-final-refresh");
    let issue = post_request(&path, &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);
    let next = cloud.gateway.send(issue).await;
    assert_eq!(next.status(), StatusCode::OK);
    let next = json_body(next).await;
    let logout = post_request("/logout", &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);
    assert_eq!(cloud.gateway.send(logout).await.status(), StatusCode::SEE_OTHER);
    let after_logout = json_post(ALPHA, "/auth/session", ORIGIN, json!({"handoff": next["handoff"]}));
    assert_eq!(cloud.gateway.send(after_logout).await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn sign_in_aliases_are_refused_before_they_reach_the_core() {
    let cloud = Cloud::start().await;
    for (route, content_type, body) in [
        ("session", "application/json", r#"{"token":"inert-fixture"}"#),
        ("sign-in", "application/x-www-form-urlencoded", "token=inert-fixture"),
    ] {
        for alias in [
            format!("/auth/{route}/"),
            format!("//auth/{route}"),
            format!("/auth//{route}"),
            format!("/%61uth/{route}"),
            format!("/auth%2F{route}"),
            format!("/auth/./{route}"),
            format!("/api/mcp/../../auth/{route}"),
            format!("/api/mcp/%2e%2e/%2E%2E/auth/{route}"),
            format!("/api/health?%5F%5Fpath=%2E%2E%2Fauth%2F{route}"),
        ] {
            let request = Request::builder()
                .method(Method::POST)
                .uri(&alias)
                .header(header::HOST, BRAVO)
                .header(header::ORIGIN, format!("https://{BRAVO}"))
                .header(header::CONTENT_TYPE, content_type)
                .body(Body::from(body))
                .unwrap();
            let response = cloud.gateway.send(request).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{alias}");
            assert!(!response.headers().contains_key(header::SET_COOKIE), "{alias}");
            assert_eq!(cloud.bravo.requests.load(Ordering::SeqCst), 0, "{alias}");
        }
    }
}

#[tokio::test]
async fn a_workos_outage_keeps_the_dashboard_session_and_allows_handoff_retry() {
    let cloud = Cloud::start().await;
    let path = format!("/workspaces/{}/open", cloud.alpha_id);
    let dashboard = cloud.h.dashboard(&cloud.alice).await;
    let issue = || post_request(&path, &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);
    cloud.h.workos.allow_refresh(REFRESH, ALICE, SID, ACCESS_UNTIL, "rotated");
    for failure in
        [RefreshFailure::Timeout, RefreshFailure::Http(408), RefreshFailure::Http(429), RefreshFailure::Http(503)]
    {
        cloud.h.workos.fail_next_refresh(failure);
        let response = cloud.h.request(issue()).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!response.headers().contains_key(header::SET_COOKIE));
        assert!(read_body(response).await.contains("Try again"));
        assert!(cloud.h.dashboard(&cloud.alice).await.contains("Your workspaces"));
    }
    // The dashboard's own expired access token uses the same refresh policy.
    cloud.h.conn().execute("UPDATE dashboard_sessions SET access_until = 0", []).unwrap();
    cloud.h.workos.fail_next_refresh(RefreshFailure::Http(502));
    let response = cloud.h.request(get_request("/", Some(&cloud.alice))).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(read_body(response).await.contains("Try again"));
    assert_eq!(cloud.h.request(issue()).await.status(), StatusCode::OK);
    assert!(cloud.h.dashboard(&cloud.alice).await.contains("Your workspaces"));
}

#[tokio::test]
async fn a_refused_workos_refresh_ends_the_dashboard_session() {
    let cloud = Cloud::start().await;
    let path = format!("/workspaces/{}/open", cloud.alpha_id);
    let dashboard = cloud.h.dashboard(&cloud.alice).await;
    let issue = || post_request(&path, &cloud.alice, ORIGIN, Some(csrf(&dashboard)), Value::Null);
    assert_eq!(cloud.h.request(issue()).await.status(), StatusCode::UNAUTHORIZED);
    assert!(cloud.h.dashboard(&cloud.alice).await.contains("Sign in"));
    assert_eq!(cloud.h.workos.refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(cloud.h.request(issue()).await.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(cloud.h.workos.refreshes.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn websocket_origin_must_match_the_tenant_when_present() {
    let cloud = Cloud::start().await;
    let request = || {
        let mut req =
            format!("ws://{}/realtime/v1/websocket?vsn=1.0.0", cloud.gateway.address).into_client_request().unwrap();
        req.headers_mut().insert(header::HOST, HeaderValue::from_static(BRAVO));
        req
    };
    let origin = HeaderValue::from_str(&format!("https://{BRAVO}")).unwrap();
    let foreign = HeaderValue::from_str(&format!("https://{ALPHA}")).unwrap();
    for origins in [vec![foreign], vec![HeaderValue::from_static("null")], vec![origin.clone(), origin.clone()]] {
        let mut req = request();
        for value in origins {
            req.headers_mut().append(header::ORIGIN, value);
        }
        let error = tokio_tungstenite::connect_async(req).await.unwrap_err();
        let tokio_tungstenite::tungstenite::Error::Http(response) = error else { panic!("{error}") };
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(cloud.bravo.requests.load(Ordering::SeqCst), 0);
    }
    let mut req = request();
    req.headers_mut().insert(header::ORIGIN, origin);
    let (_socket, response) = tokio_tungstenite::connect_async(req).await.unwrap();
    assert_eq!(response.headers()["x-test-core"], BRAVO);
    assert_eq!(cloud.bravo.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn the_core_is_told_the_callers_address_by_the_gateway_alone() {
    let cloud = Cloud::start().await;
    let typed = |headers: &mut HeaderMap| {
        for name in [CALLER, CALLER, "x_original_caller", "x-original_caller"] {
            headers.append(name, HeaderValue::from_static("198.51.100.9"));
        }
    };
    let named = |headers: &HeaderMap| -> Vec<String> {
        headers.get_all("x-test-caller").iter().map(|value| value.to_str().unwrap().to_owned()).collect()
    };
    for connection in ["close", "close, x-original-caller"] {
        let mut req = get_from(ALPHA, "/probe-headers");
        typed(req.headers_mut());
        req.headers_mut().insert(header::CONNECTION, HeaderValue::from_static(connection));
        assert_eq!(named(cloud.gateway.send(req).await.headers()), ["127.0.0.1"], "{connection}");
    }
    for connection in ["Upgrade", "Upgrade, x-original-caller"] {
        let mut req =
            format!("ws://{}/realtime/v1/websocket?vsn=1.0.0", cloud.gateway.address).into_client_request().unwrap();
        req.headers_mut().insert(header::HOST, HeaderValue::from_static(ALPHA));
        typed(req.headers_mut());
        req.headers_mut().insert(header::CONNECTION, HeaderValue::from_static(connection));
        let (_socket, response) = tokio_tungstenite::connect_async(req).await.unwrap();
        assert_eq!(named(response.headers()), ["127.0.0.1"], "{connection}");
    }
}

#[tokio::test]
async fn websocket_and_multi_megabyte_bodies_are_streamed() {
    let cloud = Cloud::start().await;
    let mut request =
        format!("ws://{}/realtime/v1/websocket?vsn=1.0.0", cloud.gateway.address).into_client_request().unwrap();
    request.headers_mut().insert(header::HOST, HeaderValue::from_static(BRAVO));
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(response.headers()["x-test-core"], BRAVO);
    socket
        .send(Message::Text(r#"{"topic":"phoenix","event":"heartbeat","payload":{},"ref":"1"}"#.into()))
        .await
        .unwrap();
    let reply = timeout(Duration::from_secs(5), socket.next()).await.unwrap().unwrap().unwrap();
    let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
    assert_eq!(reply["event"], "phx_reply");
    assert_eq!(reply["payload"]["status"], "ok");

    let count = 6 * 1024 * 1024;
    let first = Bytes::from_static(b"first bytes");
    let proceed = Arc::new(Notify::new());
    let send_more = proceed.clone();
    let body = futures_util::stream::once(async move { Ok::<_, Infallible>(first) }).chain(futures_util::stream::once(
        async move {
            send_more.notified().await;
            Ok(Bytes::from(vec![0xa5; count]))
        },
    ));
    let upload = Request::builder()
        .method(Method::POST)
        .uri("/probe-upload")
        .header(header::HOST, ALPHA)
        .body(Body::from_stream(body))
        .unwrap();
    let (first_upload, response) = tokio::join!(
        timeout(Duration::from_secs(5), cloud.first_upload_bytes.notified()),
        timeout(Duration::from_secs(5), cloud.gateway.send(upload)),
    );
    first_upload.unwrap();
    // The core receives request bytes and the caller receives response bytes before either body ends.
    let mut response = response.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let first = timeout(Duration::from_secs(5), response.body_mut().frame()).await.unwrap().unwrap().unwrap();
    assert_eq!(first.into_data().unwrap(), Bytes::from_static(b"first bytes"));
    proceed.notify_one();
    let rest = timeout(Duration::from_secs(10), response.into_body().collect()).await.unwrap().unwrap().to_bytes();
    assert_eq!(rest.len(), count);
    assert!(rest.iter().all(|byte| *byte == 0xa5));
}

pub(crate) async fn open_stream(gateway: &Server, host: &str) -> (Incoming, Arc<Notify>) {
    let proceed = Arc::new(Notify::new());
    let send_more = proceed.clone();
    let body = futures_util::stream::iter([Ok::<_, Infallible>(Bytes::from_static(b"first"))]).chain(
        futures_util::stream::once(async move {
            send_more.notified().await;
            Ok(Bytes::from_static(b"second"))
        }),
    );
    let request = Request::post("/probe-upload").header(header::HOST, host).body(Body::from_stream(body)).unwrap();
    let response = gateway.send(request).await;
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body();
    let first = timeout(Duration::from_secs(5), body.frame()).await.unwrap().unwrap().unwrap();
    assert_eq!(first.into_data().unwrap(), "first");
    (body, proceed)
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

async fn open_socket(cloud: &Cloud, host: &str) -> Socket {
    let mut request =
        format!("ws://{}/realtime/v1/websocket?vsn=1.0.0", cloud.gateway.address).into_client_request().unwrap();
    request.headers_mut().insert(header::HOST, HeaderValue::from_str(host).unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

async fn assert_revoked(mut stream: Incoming, mut socket: Socket) {
    let (http, websocket) =
        tokio::join!(timeout(Duration::from_secs(2), stream.frame()), timeout(Duration::from_secs(2), socket.next()),);
    assert!(http.expect("response was still open").is_some_and(|frame| frame.is_err()));
    match websocket.expect("tunnel was still open") {
        None | Some(Err(_)) | Some(Ok(Message::Close(_))) => (),
        other => panic!("unexpected WebSocket message after revocation: {other:?}"),
    }
}

async fn assert_connected(stream: Incoming, proceed: Arc<Notify>, socket: &mut Socket) {
    proceed.notify_one();
    let body = timeout(Duration::from_secs(2), stream.collect()).await.unwrap().unwrap().to_bytes();
    assert_eq!(body, "second");
    socket
        .send(Message::Text(r#"{"topic":"phoenix","event":"heartbeat","payload":{},"ref":"1"}"#.into()))
        .await
        .unwrap();
    let reply = timeout(Duration::from_secs(2), socket.next()).await.unwrap().unwrap().unwrap();
    let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
    assert_eq!(reply["event"], "phx_reply");
}

#[tokio::test]
async fn suspension_cuts_active_http_and_websocket_without_touching_other_workspaces() {
    let cloud = Cloud::start().await;
    let (alpha_stream, _alpha_upload) = open_stream(&cloud.gateway, ALPHA).await;
    let alpha_socket = open_socket(&cloud, ALPHA).await;
    let (bravo_stream, bravo_upload) = open_stream(&cloud.gateway, BRAVO).await;
    let mut bravo_socket = open_socket(&cloud, BRAVO).await;

    let db = &cloud.h.state.db;
    let id = &cloud.alpha_id;
    let now = crate::now();
    let job = db
        .with_connection(|conn| {
            // The gateway fixture has a live HTTP core but no Fly resources. The
            // worker must revoke ingress even when it cannot proceed to fencing.
            conn.execute(
                "UPDATE resources SET provision_step = 'complete', provision_generation = 1 WHERE workspace_id = ?1",
                [id],
            )?;
            billing::queue::enqueue(conn, "test", "suspend", id, Some((id, 1)), now)?;
            billing::queue::claim(conn, "test", now, true)
        })
        .unwrap()
        .unwrap();
    let worker = crate::provisioning::tests::Fixture::new(crate::providers::tests::Escrow::default(), false);
    crate::lifecycle::run_step(db, &worker.worker, &cloud.h.state.gateway, job, move || now).await.unwrap();
    assert_revoked(alpha_stream, alpha_socket).await;
    assert_connected(bravo_stream, bravo_upload, &mut bravo_socket).await;
    let denied = Request::get("/probe-headers").header(header::HOST, ALPHA).body(Body::empty()).unwrap();
    assert_eq!(cloud.gateway.send(denied).await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_delayed_revocation_preserves_the_new_generation() {
    let cloud = Cloud::start().await;
    let (old_stream, _old_upload) = open_stream(&cloud.gateway, ALPHA).await;
    let old_socket = open_socket(&cloud, ALPHA).await;

    cloud.h.conn().execute("UPDATE workspaces SET generation = 2 WHERE id = ?1", [&cloud.alpha_id]).unwrap();
    let (new_stream, new_upload) = open_stream(&cloud.gateway, ALPHA).await;
    let mut new_socket = open_socket(&cloud, ALPHA).await;

    cloud.h.state.gateway.disconnect_workspace(&cloud.alpha_id, Some(1));
    assert_revoked(old_stream, old_socket).await;
    assert_connected(new_stream, new_upload, &mut new_socket).await;

    let (new_stream, _upload) = open_stream(&cloud.gateway, ALPHA).await;
    cloud.h.state.gateway.disconnect_workspace(&cloud.alpha_id, None);
    assert_revoked(new_stream, new_socket).await;
}
