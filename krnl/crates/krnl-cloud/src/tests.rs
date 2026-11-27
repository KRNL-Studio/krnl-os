use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use axum::body::{to_bytes, Body};
use krnl_api::remote_auth::{Answer, WorkosApi};
use krnl_store::rusqlite::{params, Connection};
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING as ES256};
use serde_json::{json, Value};
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

use super::*;

const HOST: &str = "app.krnlcloud.test";
const ORIGIN: &str = "https://app.krnlcloud.test";
const REDIRECT: &str = "https://app.krnlcloud.test/auth/callback";
const CLIENT: &str = "client_fixture";
const REFRESH: &str = "synthetic-refresh-material";
const AUTH_TIME: i64 = 1_700_000_000;

struct Grant {
    challenge: String,
    claims: Value,
    user: String,
}

struct FakeWorkos {
    grants: Mutex<HashMap<String, Grant>>,
    exchanges: AtomicUsize,
    key: EcdsaKeyPair,
}

impl FakeWorkos {
    fn new() -> Self {
        let rng = SystemRandom::new();
        let key = EcdsaKeyPair::generate_pkcs8(&ES256, &rng).unwrap();
        Self {
            grants: Mutex::default(),
            exchanges: AtomicUsize::new(0),
            key: EcdsaKeyPair::from_pkcs8(&ES256, key.as_ref(), &rng).unwrap(),
        }
    }

    fn jwks(&self) -> Vec<u8> {
        let point = self.key.public_key().as_ref();
        serde_json::to_vec(&json!({"keys": [{
            "kid": "key", "kty": "EC", "crv": "P-256",
            "x": URL_SAFE_NO_PAD.encode(&point[1..33]),
            "y": URL_SAFE_NO_PAD.encode(&point[33..]),
        }]}))
        .unwrap()
    }

    fn code(&self, flow: &Flow, user: &str, edit: impl FnOnce(&mut Value)) -> String {
        let mut claims = json!({
            "sub": user, "iss": AuthKitConfig::default_issuer(CLIENT), "client_id": CLIENT,
            "auth_time": AUTH_TIME, "exp": 4_102_444_800i64,
        });
        edit(&mut claims);
        let code = random_token();
        self.grants
            .lock()
            .unwrap()
            .insert(code.clone(), Grant { challenge: flow.challenge.clone(), claims, user: user.to_owned() });
        code
    }
}

impl WorkosApi for FakeWorkos {
    fn authenticate(&self, body: Value) -> Answer<'_> {
        Box::pin(async move {
            self.exchanges.fetch_add(1, Ordering::SeqCst);
            assert_eq!(body["grant_type"], "authorization_code");
            assert_eq!(body["client_id"], CLIENT);
            assert_eq!(body["client_secret"], "synthetic-authkit-api-key");
            let grants = self.grants.lock().unwrap();
            let Some(grant) = body["code"].as_str().and_then(|code| grants.get(code)) else {
                return Ok((400, json!({"error": "invalid_grant"})));
            };
            let verifier = body["code_verifier"].as_str().unwrap();
            let challenge = ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes());
            if URL_SAFE_NO_PAD.encode(challenge) != grant.challenge {
                return Ok((400, json!({"error": "invalid_grant"})));
            }
            let head = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","kid":"key"}"#);
            let claims = URL_SAFE_NO_PAD.encode(grant.claims.to_string());
            let signed = format!("{head}.{claims}");
            let sig = self.key.sign(&SystemRandom::new(), signed.as_bytes()).unwrap();
            let token = format!("{signed}.{}", URL_SAFE_NO_PAD.encode(sig));
            // Keep the grant reusable on purpose. Replay protection must come from the dashboard.
            Ok((
                200,
                json!({ "user": { "id": grant.user, "email": "shared@example.test" },
                             "access_token": token, "refresh_token": REFRESH }),
            ))
        })
    }
}

struct Harness {
    _dir: TempDir,
    app: Router,
    db_path: PathBuf,
    workos: Arc<FakeWorkos>,
}

impl Harness {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("control.db");
        let workos = Arc::new(FakeWorkos::new());
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            callback: parse_callback(REDIRECT).unwrap(),
            auth: DashboardAuth::new(AuthKitConfig {
                client_id: CLIENT.into(),
                api_key: "synthetic-authkit-api-key".into(),
            })
            .unwrap()
            .with_test_provider(workos.clone(), workos.jwks()),
            db_path: db_path.clone(),
            db_key: Zeroizing::new([2; 32]),
            cookie_key: Zeroizing::new([3; 32]),
        };
        let app = router(config).unwrap();
        Self { _dir: dir, app, db_path, workos }
    }

    fn conn(&self) -> Connection {
        krnl_store::open_encrypted_connection(&self.db_path, &[2; 32]).unwrap()
    }

    async fn request(&self, request: Request) -> Response {
        self.app.clone().oneshot(request).await.unwrap()
    }

    async fn flow(&self, route: &str) -> Flow {
        let response = self.request(get_request(route, None)).await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        let cookie = issued_cookie(&response, FLOW_COOKIE);
        let url = Url::parse(response.headers()[header::LOCATION].to_str().unwrap()).unwrap();
        assert_eq!(url.origin().ascii_serialization(), "https://api.workos.com");
        assert_eq!(url.path(), "/user_management/authorize");
        let args: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(args["redirect_uri"], REDIRECT);
        assert_eq!(args["client_id"], CLIENT);
        assert_eq!(args["provider"], "authkit");
        assert_eq!(args["code_challenge_method"], "S256");
        assert_eq!(args["screen_hint"], if route.starts_with("/signup") { "sign-up" } else { "sign-in" });
        Flow { cookie, state: args["state"].clone(), challenge: args["code_challenge"].clone() }
    }

    async fn signin(&self, user: &str) -> String {
        let flow = self.flow("/signup?return_to=https://outside.test").await;
        let code = self.workos.code(&flow, user, |_| {});
        let response = self.request(flow.callback(&code)).await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(response.headers()[header::LOCATION], "/");
        assert!(response.headers().get_all(header::SET_COOKIE).iter().any(|value| {
            let value = value.to_str().unwrap();
            value.starts_with(&format!("{FLOW_COOKIE}=;")) && value.ends_with("Max-Age=0")
        }));
        issued_cookie(&response, SESSION_COOKIE)
    }

    async fn dashboard(&self, cookie: &str) -> String {
        let response = self.request(get_request("/", Some(cookie))).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::REFERRER_POLICY], "same-origin");
        assert!(response.headers().contains_key(header::CONTENT_SECURITY_POLICY));
        read_body(response).await
    }
}

fn issued_cookie(response: &Response, name: &str) -> String {
    let value = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|value| value.to_str().unwrap())
        .find(|line| line.starts_with(&format!("{name}=")))
        .unwrap();
    for attr in ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"] {
        assert!(value.split("; ").any(|v| v == attr));
    }
    assert!(!value.to_ascii_lowercase().contains("domain="));
    value.split(';').next().unwrap().to_owned()
}

async fn read_body(response: Response) -> String {
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}

fn get_request(path: &str, cookie: Option<&str>) -> Request {
    let mut request = Request::builder().uri(path).header(header::HOST, HOST);
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie);
    }
    request.body(Body::empty()).unwrap()
}

struct Flow {
    cookie: String,
    state: String,
    challenge: String,
}

impl Flow {
    fn callback(&self, code: &str) -> Request {
        get_request(&format!("/auth/callback?code={code}&state={}", self.state), Some(&self.cookie))
    }
}

fn assert_no_session(response: &Response, status: StatusCode) {
    assert_eq!(response.status(), status);
    assert!(response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .all(|header| { !header.to_str().unwrap().starts_with(SESSION_COOKIE) }));
}

#[tokio::test]
async fn refuses_state_cookie_and_pkce_tampering() {
    let h = Harness::new();
    let flow = h.flow("/login").await;
    let code = h.workos.code(&flow, "user_alice", |_| {});
    let callback = format!("/auth/callback?code={code}&state={}", random_token());
    assert_no_session(&h.request(get_request(&callback, Some(&flow.cookie))).await, StatusCode::BAD_REQUEST);

    let flow = h.flow("/login").await;
    let code = h.workos.code(&flow, "user_alice", |_| {});
    let mut forged = flow.callback(&code);
    forged.headers_mut().insert(header::COOKIE, format!("{FLOW_COOKIE}={}", random_token()).parse().unwrap());
    assert_no_session(&h.request(forged).await, StatusCode::BAD_REQUEST);
    assert_eq!(h.workos.exchanges.load(Ordering::SeqCst), 0);

    // An authorization code from a different PKCE challenge cannot finish this flow.
    let other = h.flow("/login").await;
    let other_code = h.workos.code(&other, "user_alice", |_| {});
    assert_no_session(&h.request(flow.callback(&other_code)).await, StatusCode::UNAUTHORIZED);
    assert_eq!(h.workos.exchanges.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn consumes_callbacks_once_and_rejects_expired_flows() {
    let h = Harness::new();
    let flow = h.flow("/signup").await;
    let code = h.workos.code(&flow, "user_alice", |_| {});
    let (first, second) = tokio::join!(h.request(flow.callback(&code)), h.request(flow.callback(&code)));
    let mut statuses = [first.status(), second.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::SEE_OTHER, StatusCode::BAD_REQUEST]);
    assert_no_session(&h.request(flow.callback(&code)).await, StatusCode::BAD_REQUEST);
    assert_eq!(h.workos.exchanges.load(Ordering::SeqCst), 1);
    let flow = h.flow("/signup").await;
    let code = h.workos.code(&flow, "user_second", |_| {});
    h.conn().execute("UPDATE auth_flows SET expires_at = 0", []).unwrap();
    assert_no_session(&h.request(flow.callback(&code)).await, StatusCode::BAD_REQUEST);
    assert_eq!(h.workos.exchanges.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn refuses_signed_wrong_issuer_client_audience_and_user() {
    let h = Harness::new();
    for (claim, wrong) in [
        ("iss", "https://other.example.test"),
        ("client_id", "client_other"),
        ("aud", "another-app"),
        ("sub", "user_bob"),
    ] {
        let flow = h.flow("/login").await;
        let code = h.workos.code(&flow, "user_alice", |claims| claims[claim] = json!(wrong));
        assert_no_session(&h.request(flow.callback(&code)).await, StatusCode::UNAUTHORIZED);
    }
    let accounts: i64 = h.conn().query_row("SELECT count(*) FROM accounts", [], |row| row.get(0)).unwrap();
    assert_eq!(accounts, 0);
}

fn csrf(html: &str) -> &str {
    html.split_once(r#"name="csrf_token" value=""#).unwrap().1.split('"').next().unwrap()
}

fn post_request(path: &str, cookie: &str, origin: &str, token: Option<&str>, body: Value) -> Request {
    let mut req = Request::builder()
        .method(Method::POST)
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        req = req.header("x-csrf-token", token);
    }
    req.body(Body::from(body.to_string())).unwrap()
}

fn solo(name: &str, slug: &str) -> Value {
    json!({"display_name": name, "slug": slug, "plan": "solo", "seats": 1})
}

async fn create(h: &Harness, cookie: &str, csrf: &str, body: Value) -> Value {
    let response = h.request(post_request("/workspaces", cookie, ORIGIN, Some(csrf), body)).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    serde_json::from_str(&read_body(response).await).unwrap()
}

#[tokio::test]
async fn a_session_can_only_read_its_own_workspaces_and_cannot_claim_anothers() {
    let h = Harness::new();
    let alice = h.signin("user_alice").await;
    let bob = h.signin("user_bob").await; // The fixture gives both the same email.
    let alice_page = h.dashboard(&alice).await;
    let bob_page = h.dashboard(&bob).await;
    let workspace = create(&h, &alice, csrf(&alice_page), solo("<Alice & co>", " Alice-Work ")).await;
    assert_eq!(workspace["slug"], "alice-work");
    assert_eq!(workspace["status"], "pending_checkout");
    assert_eq!(workspace["region"], "sin");
    let id = workspace["id"].as_str().unwrap();
    assert!(Uuid::parse_str(id).is_ok());
    let path = format!("/workspaces/{id}/status");
    assert_eq!(h.request(get_request(&path, Some(&alice))).await.status(), StatusCode::OK);
    assert_eq!(h.request(get_request(&path, Some(&bob))).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(h.request(get_request(&path, None)).await.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        h.request(post_request(&path, &bob, ORIGIN, Some(csrf(&bob_page)), json!({}))).await.status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    let mut forged = solo("Forged", "alice-other");
    forged["owner_id"] = json!("user_alice");
    forged["id"] = json!(id);
    let response = h.request(post_request("/workspaces", &bob, ORIGIN, Some(csrf(&bob_page)), forged)).await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let response = h
        .request(post_request(
            "/workspaces",
            &bob,
            ORIGIN,
            Some(csrf(&bob_page)),
            solo("Claim of Alice's slug", "alice-work"),
        ))
        .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let first = read_body(h.request(get_request(&path, Some(&alice))).await).await;
    assert_eq!(serde_json::from_str::<Value>(&first).unwrap(), workspace);
    let page = h.dashboard(&alice).await;
    assert!(page.contains("&lt;Alice &amp; co&gt;"));
    assert!(!h.dashboard(&bob).await.contains("alice-work"));
}

#[tokio::test]
async fn csrf_binds_both_writes_to_the_session_and_checks_browser_origin() {
    let h = Harness::new();
    let alice = h.signin("user_alice").await;
    let bob = h.signin("user_bob").await;
    let alice_page = h.dashboard(&alice).await;
    let bob_page = h.dashboard(&bob).await;
    for path in ["/workspaces", "/logout"] {
        for (origin, token) in [
            (ORIGIN, None),
            (ORIGIN, Some(csrf(&bob_page))),
            ("https://tenant.krnlcloud.test", Some(csrf(&alice_page))),
        ] {
            let req = post_request(path, &alice, origin, token, solo("Name", "some-slug"));
            assert_eq!(h.request(req).await.status(), StatusCode::FORBIDDEN);
        }
        let mut req = post_request(path, &alice, ORIGIN, Some(csrf(&alice_page)), solo("Name", "some-slug"));
        req.headers_mut().insert("sec-fetch-site", HeaderValue::from_static("same-site"));
        assert_eq!(h.request(req).await.status(), StatusCode::FORBIDDEN);
    }
    let page = h.dashboard(&alice).await;
    assert!(page.contains("No workspaces yet."));
    let space = create(&h, &alice, csrf(&page), solo("Name", "some-slug")).await;
    let res = h.request(post_request("/logout", &alice, ORIGIN, Some(csrf(&page)), json!({}))).await;
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert!(res.headers()[header::SET_COOKIE].to_str().unwrap().ends_with("Max-Age=0"));
    let path = format!("/workspaces/{}/status", space["id"].as_str().unwrap());
    assert_eq!(h.request(get_request(&path, Some(&alice))).await.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_dashboard_session_has_only_a_digest_and_sealed_refresh_material() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let db = h.conn();
    let (digest, envelope, auth_time): (Vec<u8>, Vec<u8>, i64) = db
        .query_row("SELECT digest, refresh_ciphertext, authenticated_at FROM dashboard_sessions", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .unwrap();
    assert_eq!(auth_time, AUTH_TIME);
    let session_key = keyed_hash(&[3; 32], b"krnl-cloud session/v1");
    let token = cookie.split_once('=').unwrap().1;
    assert_eq!(digest, keyed_hash(&session_key, token.as_bytes()));
    assert!(!envelope.windows(REFRESH.len()).any(|part| part == REFRESH.as_bytes()));
    let key = keyed_hash(&[3; 32], b"krnl-cloud refresh/v1");
    let cipher = Aes256Gcm::new((&key).into());
    let nonce: [u8; 12] = envelope[..12].try_into().unwrap();
    let plaintext = cipher.decrypt((&nonce).into(), Payload { msg: &envelope[12..], aad: &digest }).unwrap();
    assert_eq!(plaintext, REFRESH.as_bytes());
    assert!(cipher.decrypt((&nonce).into(), Payload { msg: &envelope[12..], aad: &[0; 32] }).is_err());
    assert!(krnl_store::open_encrypted_connection(&h.db_path, &[9; 32]).is_err());
    assert!(Connection::open(&h.db_path)
        .unwrap()
        .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get::<_, i64>(0))
        .is_err());
    assert!(!std::fs::read(&h.db_path).unwrap().starts_with(b"SQLite format 3"));
    db.execute("UPDATE dashboard_sessions SET expires_at = 0", []).unwrap();
    assert!(h.dashboard(&cookie).await.contains("Sign in"));
}

#[tokio::test]
async fn accounts_are_reused_and_audit_records_the_actor_and_workspace() {
    let h = Harness::new();
    let alice = h.signin("user_alice").await;
    let page = h.dashboard(&alice).await;
    let workspace = create(&h, &alice, csrf(&page), solo("Original", "original")).await;
    assert_eq!(
        h.request(post_request("/logout", &alice, ORIGIN, Some(csrf(&page)), json!({}))).await.status(),
        StatusCode::SEE_OTHER
    );
    let alice_again = h.signin("user_alice").await;
    assert_ne!(alice, alice_again);
    assert!(h.dashboard(&alice_again).await.contains("Original"));

    let conn = h.conn();
    let account: String =
        conn.query_row("SELECT id FROM accounts WHERE workos_subject = 'user_alice'", [], |row| row.get(0)).unwrap();
    let mut stmt = conn.prepare("SELECT actor_id, workspace_id, event FROM audit ORDER BY id").unwrap();
    let records: Vec<(String, Option<String>, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        records,
        vec![
            (account.clone(), None, "account.registered".into()),
            (account.clone(), None, "session.started".into()),
            (account.clone(), Some(workspace["id"].as_str().unwrap().into()), "workspace.reserved".into()),
            (account.clone(), None, "session.ended".into()),
            (account, None, "session.started".into()),
        ]
    );
}

#[test]
fn slugs_are_ascii_dns_labels_and_infrastructure_names_are_reserved() {
    for (requested, valid) in [(" A-b-3 ", "a-b-3"), ("001", "001"), ("my--name", "my--name")] {
        assert_eq!(db::normalise_slug(requested).as_deref(), Some(valid));
    }
    assert!(db::normalise_slug(&"a".repeat(40)).is_some());
    for invalid in [
        "",
        "ab",
        "-abc",
        "abc-",
        "a_b",
        "a.b",
        "a/b",
        "a b",
        "ñoño",
        "xn--nono-sona",
        "🦀krnl",
        "ｋｒｎｌ",
        " APP ",
        "www",
        "admin",
        "api",
        "mail",
        "status",
        "support",
        "help",
        "docs",
        "dashboard",
        "billing",
        "next",
        "os",
        "krnl",
        &"a".repeat(41),
    ] {
        assert!(db::normalise_slug(invalid).is_none(), "{invalid}");
    }
}

#[tokio::test]
async fn simultaneous_reservations_across_connections_have_one_winner() {
    let h = Harness::new();
    h.signin("user_alice").await;
    h.signin("user_bob").await;
    let dbs = [ControlDb::open(&h.db_path, &[2; 32]).unwrap(), ControlDb::open(&h.db_path, &[2; 32]).unwrap()];
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let reserve = |db: ControlDb, user: &'static str| {
        let barrier = barrier.clone();
        async move {
            db.run(move |conn| {
                let owner: String =
                    conn.query_row("SELECT id FROM accounts WHERE workos_subject = ?1", [user], |row| row.get(0))?;
                barrier.wait();
                db::reserve_workspace(
                    conn,
                    &owner,
                    NewWorkspace { display_name: "Name".into(), slug: "the-slug".into(), plan: Plan::Team, seats: 2 },
                    AUTH_TIME,
                )
            })
            .await
            .unwrap()
        }
    };
    let [first, second] = dbs;
    let (first, second) = tokio::join!(reserve(first, "user_alice"), reserve(second, "user_bob"));
    assert_ne!(first.is_some(), second.is_some());
    let conn = h.conn();
    for table in ["workspaces", "slug_reservations"] {
        let count: i64 = conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get(0)).unwrap();
        assert_eq!(count, 1);
    }
    let audit: i64 =
        conn.query_row("SELECT count(*) FROM audit WHERE event = 'workspace.reserved'", [], |row| row.get(0)).unwrap();
    assert_eq!(audit, 1);
}

#[tokio::test]
async fn expiry_releases_only_reserved_slugs_and_preserves_workspace_ids() {
    let h = Harness::new();
    let alice = h.signin("user_alice").await;
    let page = h.dashboard(&alice).await;
    let token = csrf(&page);
    let abandoned = create(&h, &alice, token, solo("Expired", "available-again")).await;
    let assigned = create(&h, &alice, token, solo("Assigned", "permanent")).await;
    let assigned_id = assigned["id"].as_str().unwrap();
    let conn = h.conn();
    conn.execute("UPDATE workspaces SET slug = ?1 WHERE id = ?2", params!["permanent", assigned_id]).unwrap();
    conn.execute("UPDATE slug_reservations SET expires_at = 0", []).unwrap();
    let path = format!("/workspaces/{}/status", abandoned["id"].as_str().unwrap());
    let status = read_body(h.request(get_request(&path, Some(&alice))).await).await;
    let status: Value = serde_json::from_str(&status).unwrap();
    assert_eq!(status["id"], abandoned["id"]);
    assert_eq!(status["status"], "reservation_expired");
    assert!(status["slug"].is_null());

    let next = create(&h, &alice, token, solo("Second reservation", "available-again")).await;
    assert_ne!(next["id"], abandoned["id"]);
    let response =
        h.request(post_request("/workspaces", &alice, ORIGIN, Some(token), solo("Other", "permanent"))).await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn team_seats_and_dashboard_host_are_validated() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let token = csrf(&page);
    for (plan, seats) in [("solo", 0), ("solo", 2), ("team", 1), ("unknown", 2)] {
        let payload = json!({"display_name": "Name", "slug": "the-slug", "plan": plan, "seats": seats});
        let response = h.request(post_request("/workspaces", &cookie, ORIGIN, Some(token), payload)).await;
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }
    let team =
        create(&h, &cookie, token, json!({"display_name": "Name", "slug": "the-slug", "plan": "team", "seats": 2}))
            .await;
    assert_eq!(team["seats"], 2);
    let req = Request::builder()
        .uri("/signup")
        .header(header::HOST, "tenant.krnlcloud.test")
        .header("x-forwarded-host", HOST)
        .body(Body::empty())
        .unwrap();
    let response = h.request(req).await;
    assert_eq!(response.status(), StatusCode::MISDIRECTED_REQUEST);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
}

#[test]
fn startup_requires_config_and_an_exact_https_callback() {
    let pairs = [
        ("KRNL_CLOUD_DB_KEY_HEX", "12".repeat(32)),
        ("KRNL_CLOUD_COOKIE_KEY_HEX", "34".repeat(32)),
        ("KRNL_CLOUD_CALLBACK_URL", REDIRECT.into()),
        ("KRNL_CLOUD_WORKOS_CLIENT_ID", CLIENT.into()),
        ("KRNL_WORKOS_API_KEY", "synthetic-authkit-api-key".into()),
        ("KRNL_CLOUD_DB_PATH", "control.db".into()),
    ];
    let get = |name: &str| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
    assert!(Config::read(get).is_ok());
    for (missing, _) in &pairs {
        assert!(Config::read(|name| if name == *missing { None } else { get(name) }).is_err());
    }
    for bad in [
        "http://app.krnlcloud.test/auth/callback",
        "https://app.krnlcloud.test/auth/callback?next=//outside.test",
        "https://app.krnlcloud.test/auth/callback#fragment",
        "https://app.krnlcloud.test/not-the-callback",
        "https://user@app.krnlcloud.test/auth/callback",
        "https://app.krnlcloud.test/foo/../auth/callback",
    ] {
        assert!(parse_callback(bad).is_err());
    }
}

#[test]
fn freshness_checks_signed_auth_time() {
    let window = Duration::from_secs(300);
    assert!(require_fresh_sign_in(Some(700), 1000, window).is_ok());
    assert!(require_fresh_sign_in(Some(699), 1000, window).is_err());
    assert!(require_fresh_sign_in(Some(1001), 1000, window).is_err());
    assert!(require_fresh_sign_in(None, 1000, window).is_err());
}
