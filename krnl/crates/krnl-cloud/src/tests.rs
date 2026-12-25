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

ctor::declarative::ctor! {
    #[ctor(unsafe)]
    fn configure_sqlite_for_unit_tests() {
        // SAFETY: This runs before the harness starts any tests. Separate fixtures need
        // no shared allocation count, which takes a lock on every SQLite allocation.
        unsafe { krnl_store::test_support::disable_sqlite_memory_accounting() };
        krnl_store::test_support::allow_many_open_files();
    }
}

#[test]
fn cloud_fixtures_do_not_share_an_allocation_counter() {
    let h = Harness::new();
    let _conn = h.conn();
    // SAFETY: SQLite supports querying its allocation count concurrently.
    assert_eq!(unsafe { krnl_store::rusqlite::ffi::sqlite3_memory_used() }, 0);
}

#[path = "device/tests.rs"]
mod device_tests;
#[path = "gateway/tests.rs"]
pub(crate) mod gateway_tests;

const HOST: &str = "app.krnlcloud.test";
const ORIGIN: &str = "https://app.krnlcloud.test";
const REDIRECT: &str = "https://app.krnlcloud.test/auth/callback";
const LOGOUT_RETURN: &str = "https://app.krnlcloud.test/";
const CLIENT: &str = "client_fixture";
const ISSUER: &str = "https://login.example.test";
const EMAIL: &str = "shared@example.test";
const REFRESH: &str = "synthetic-refresh-material";
const SID: &str = "session_fixture";
const AUTH_TIME: i64 = 1_700_000_000;
const ACCESS_UNTIL: i64 = 4_102_444_800;

struct Grant {
    challenge: String,
    claims: Value,
    user: Value,
}

struct RefreshGrant {
    token: String,
    claims: Value,
    user: Value,
    new_token: String,
    expected_org: Option<String>,
}

enum RefreshFailure {
    Timeout,
    Http(u16),
    Workos(u16, &'static str),
}

struct FakeWorkos {
    grants: Mutex<HashMap<String, Grant>>,
    exchanges: AtomicUsize,
    refreshes: AtomicUsize,
    refresh_grant: Mutex<Option<RefreshGrant>>,
    next_refresh_failure: Mutex<Option<RefreshFailure>>,
    /// A test that holds this has WorkOS think about a refresh until it lets go.
    thinking: tokio::sync::Mutex<()>,
    key: EcdsaKeyPair,
}

impl FakeWorkos {
    fn new() -> Self {
        let rng = SystemRandom::new();
        let key = EcdsaKeyPair::generate_pkcs8(&ES256, &rng).unwrap();
        Self {
            grants: Mutex::default(),
            exchanges: AtomicUsize::new(0),
            refreshes: AtomicUsize::new(0),
            refresh_grant: Mutex::default(),
            next_refresh_failure: Mutex::default(),
            thinking: tokio::sync::Mutex::default(),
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
        self.code_for_profile(flow, user, Self::profile(user), edit)
    }

    fn profile(user: &str) -> Value {
        json!({"id": user, "email": EMAIL, "email_verified": true})
    }

    fn code_for_profile(&self, flow: &Flow, user: &str, profile: Value, edit: impl FnOnce(&mut Value)) -> String {
        let mut claims = Self::claims(user, SID, ACCESS_UNTIL);
        edit(&mut claims);
        let code = random_token();
        self.grants
            .lock()
            .unwrap()
            .insert(code.clone(), Grant { challenge: flow.challenge.clone(), claims, user: profile });
        code
    }

    fn claims(user: &str, sid: &str, exp: i64) -> Value {
        json!({
            "sub": user, "sid": sid, "iss": ISSUER, "client_id": CLIENT,
            "auth_time": AUTH_TIME, "exp": exp,
        })
    }

    fn allow_refresh(&self, token: &str, user: &str, sid: &str, exp: i64, new_token: &str) {
        self.allow_refresh_with_claims(token, Self::claims(user, sid, exp), user, None, new_token);
    }

    fn allow_refresh_with_claims(
        &self,
        token: &str,
        claims: Value,
        user: &str,
        expected_org: Option<&str>,
        new_token: &str,
    ) {
        *self.refresh_grant.lock().unwrap() = Some(RefreshGrant {
            token: token.into(),
            claims,
            user: Self::profile(user),
            new_token: new_token.into(),
            expected_org: expected_org.map(str::to_owned),
        });
    }

    fn fail_next_refresh(&self, failure: RefreshFailure) {
        *self.next_refresh_failure.lock().unwrap() = Some(failure);
    }

    fn revoke(&self) {
        self.refresh_grant.lock().unwrap().take();
    }

    fn answer(&self, claims: &Value, user: &Value, refresh: &str) -> (u16, Value) {
        let head = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","kid":"key"}"#);
        let claims = URL_SAFE_NO_PAD.encode(claims.to_string());
        let signed = format!("{head}.{claims}");
        let sig = self.key.sign(&SystemRandom::new(), signed.as_bytes()).unwrap();
        let token = format!("{signed}.{}", URL_SAFE_NO_PAD.encode(sig));
        (
            200,
            json!({
                "user": user,
                "access_token": token, "refresh_token": refresh,
            }),
        )
    }
}

impl WorkosApi for FakeWorkos {
    fn authenticate(&self, body: Value) -> Answer<'_> {
        Box::pin(async move {
            assert_eq!(body["client_id"], CLIENT);
            assert_eq!(body["client_secret"], "synthetic-authkit-api-key");
            if body["grant_type"] == "refresh_token" {
                self.refreshes.fetch_add(1, Ordering::SeqCst);
                drop(self.thinking.lock().await);
                let mut grant = self.refresh_grant.lock().unwrap();
                if let Some(grant) = grant.as_ref() {
                    assert_eq!(body.get("organization_id").and_then(Value::as_str), grant.expected_org.as_deref());
                }
                if let Some(failure) = self.next_refresh_failure.lock().unwrap().take() {
                    return match failure {
                        RefreshFailure::Timeout => Err(anyhow::anyhow!("WorkOS did not answer in time")),
                        RefreshFailure::Http(status) => Ok((status, Value::Null)),
                        RefreshFailure::Workos(status, code) => Ok((status, json!({"error": code}))),
                    };
                }
                if grant.as_ref().is_some_and(|g| body["refresh_token"] == g.token) {
                    let grant = grant.take().unwrap();
                    return Ok(self.answer(&grant.claims, &grant.user, &grant.new_token));
                }
                return Ok((400, json!({"error": "invalid_grant"})));
            }
            self.exchanges.fetch_add(1, Ordering::SeqCst);
            assert_eq!(body["grant_type"], "authorization_code");
            let grants = self.grants.lock().unwrap();
            let Some(grant) = body["code"].as_str().and_then(|code| grants.get(code)) else {
                return Ok((400, json!({"error": "invalid_grant"})));
            };
            let verifier = body["code_verifier"].as_str().unwrap();
            let challenge = ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes());
            if URL_SAFE_NO_PAD.encode(challenge) != grant.challenge {
                return Ok((400, json!({"error": "invalid_grant"})));
            }
            // Keep the grant reusable on purpose. Replay protection must come from the dashboard.
            Ok(self.answer(&grant.claims, &grant.user, REFRESH))
        })
    }
}

pub(crate) struct Harness {
    _dir: TempDir,
    app: Router,
    state: Arc<Dashboard>,
    db_path: PathBuf,
    workos: Arc<FakeWorkos>,
}

impl Harness {
    fn new() -> Self {
        Self::admitting(Admission::Invite)
    }

    fn admitting(admission: Admission) -> Self {
        Self::with_proxies(admission, None)
    }

    fn with_proxies(admission: Admission, proxies: Option<&str>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("control.db");
        let workos = Arc::new(FakeWorkos::new());
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            door: None,
            gateway: crate::gateway::Config::new("krnlcloud.test".into(), &REDIRECT.parse().unwrap(), proxies).unwrap(),
            callback: parse_callback(REDIRECT).unwrap(),
            logout_return: LOGOUT_RETURN.parse().unwrap(),
            auth: DashboardAuth::new(
                AuthKitConfig { client_id: CLIENT.into(), api_key: "synthetic-authkit-api-key".into() },
                ISSUER.into(),
            )
            .unwrap()
            .with_test_provider(workos.clone(), workos.jwks()),
            database: DatabaseConfig { path: db_path.clone(), key: Zeroizing::new([2; 32]) },
            provisioning: None,
            billing: None,
            email_sender: None,
            cookie_key: Zeroizing::new([3; 32]),
            admission,
            trials: Trials::default(),
            init: true,
        };
        let state = Arc::new(Dashboard::new(config).unwrap());
        let app = dashboard_router(state.clone());
        Self { _dir: dir, app, state, db_path, workos }
    }

    fn conn(&self) -> Connection {
        krnl_store::open_encrypted_connection(&self.db_path, &[2; 32]).unwrap()
    }

    async fn request(&self, request: Request) -> Response {
        self.app.clone().oneshot(request).await.unwrap()
    }

    fn issue(&self, email: &str) -> String {
        let secret = random_token();
        self.conn()
            .execute(
                "INSERT INTO workspace_invites (id, digest, email, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    Uuid::new_v4().to_string(),
                    invites::digest(&secret),
                    invites::normalise_email(email),
                    AUTH_TIME,
                    ACCESS_UNTIL
                ],
            )
            .unwrap();
        secret
    }

    async fn flow(&self, route: &str) -> Flow {
        let response = self.request(get_request(route, None)).await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        Self::read_flow(&response, response.headers()[header::LOCATION].to_str().unwrap(), route.starts_with("/signup"))
    }

    fn read_flow(response: &Response, url: &str, signup: bool) -> Flow {
        let cookie = issued_cookie(response, FLOW_COOKIE);
        let url = Url::parse(url).unwrap();
        assert_eq!(url.origin().ascii_serialization(), "https://api.workos.com");
        assert_eq!(url.path(), "/user_management/authorize");
        let args: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(args["redirect_uri"], REDIRECT);
        assert_eq!(args["client_id"], CLIENT);
        assert_eq!(args["provider"], "authkit");
        assert_eq!(args["code_challenge_method"], "S256");
        assert_eq!(args["screen_hint"], if signup { "sign-up" } else { "sign-in" });
        Flow { cookie, state: args["state"].clone(), challenge: args["code_challenge"].clone() }
    }

    async fn signin(&self, user: &str) -> String {
        self.signin_as(user, FakeWorkos::profile(user)).await
    }

    async fn signin_as(&self, user: &str, profile: Value) -> String {
        let flow = self.flow("/signup?return_to=https://outside.test").await;
        self.finish_flow(&flow, user, profile).await
    }

    async fn finish_flow(&self, flow: &Flow, user: &str, profile: Value) -> String {
        let code = self.workos.code_for_profile(flow, user, profile, |_| {});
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
    issued_host_cookie(response, name, "SameSite=Lax")
}

fn issued_host_cookie(response: &Response, name: &str, same_site: &str) -> String {
    let value = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|value| value.to_str().unwrap())
        .find(|line| line.starts_with(&format!("{name}=")))
        .unwrap();
    for attr in ["Secure", "HttpOnly", same_site, "Path=/"] {
        assert!(value.split("; ").any(|v| v == attr));
    }
    assert!(!value.to_ascii_lowercase().contains("domain="));
    value.split(';').next().unwrap().to_owned()
}

async fn read_body(response: Response) -> String {
    let bytes = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
    String::from_utf8(bytes.to_vec()).unwrap()
}

pub(crate) const FORM_POLICY: &str =
    "style-src-elem 'self'; font-src 'self'; default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/// A form ends here. The refresh and the fallback link must start the same navigation.
pub(crate) async fn provider_url(response: &mut Response, label: &str) -> Url {
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers();
    assert!(!headers.contains_key(header::LOCATION));
    assert_eq!(headers[header::CONTENT_TYPE], "text/html; charset=utf-8");
    assert_eq!(headers[header::CONTENT_SECURITY_POLICY], FORM_POLICY);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    let body = std::mem::replace(response.body_mut(), Body::empty());
    let html = read_body(Response::new(body)).await;
    ui_tests::check_shell(&html, FORM_POLICY);
    assert!(!html.contains("<script"));
    let (_, rest) = html.split_once(r#"<meta http-equiv="refresh" content="0;url="#).unwrap();
    let (target, _) = rest.split_once('"').unwrap();
    assert!(html.contains(&format!(r#"<a href="{target}">{label}</a>"#)));
    assert!(!target.replace("&amp;", "").contains('&'));
    Url::parse(&target.replace("&amp;", "&")).unwrap()
}

#[tokio::test]
async fn provider_page_keeps_a_hostile_url_inside_its_attributes() {
    let url = Url::parse("https://pay.example.test/a'b;url=https://evil.test/\"<x>?q=\"<y>&url=https://evil.test&z=1")
        .unwrap();
    let text = url.as_str();
    assert!(text.contains('\'') && text.contains('&') && text.contains(";url=https://evil.test"));
    assert!(!text.contains(['"', '<', '>']));
    let escaped = text.replace('&', "&amp;").replace('\'', "&#39;");

    let response = provider_page(&url, r#"<a href="https://evil.test">Go & 'pay'</a>"#);
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
    let html = read_body(response).await;
    assert!(html.contains(&format!(r#"<meta http-equiv="refresh" content="0;url={escaped}">"#)));
    assert!(html
        .contains(&format!(r#"<a href="{escaped}">&lt;a href="https://evil.test"&gt;Go &amp; 'pay'&lt;/a&gt;</a>"#)));
    // Only the fallback link may precede the standard footer.
    let (page, _) = html.split_once("<footer>").unwrap();
    assert_eq!(page.matches("<a ").count(), 1);
    assert_eq!(html.matches("<meta http-equiv").count(), 1);
    assert!(!html.contains("<script"));
    // Nothing from the URL sits outside the two attributes. The one bare quote left is the label's own text.
    let outside = html.replace(&escaped, "");
    assert!(!outside.contains("evil.test/") && !outside.contains("pay.example.test"));
    assert_eq!(outside.matches('\'').count(), 2);
}

#[tokio::test]
async fn provider_page_refuses_a_url_that_is_not_a_web_address() {
    for target in ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd"] {
        let response = provider_page(&Url::parse(target).unwrap(), "Continue");
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY, "{target}");
        assert!(!response.headers().contains_key(header::LOCATION));
        assert_eq!(read_body(response).await, "", "{target}");
    }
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
async fn health_answers_on_the_dashboard_host_and_a_bare_address_only() {
    let h = Harness::new();
    let ask = |method: Method, host: &str, path: &str| {
        Request::builder().method(method).uri(path).header(header::HOST, host).body(Body::empty()).unwrap()
    };
    // Fly's checks address the machine itself, so the host is its private IP and port.
    for host in [HOST, "172.19.0.2:8080", "[fdaa::3]:8080"] {
        let response = h.request(ask(Method::GET, host, "/healthz")).await;
        assert_eq!(response.status(), StatusCode::OK, "{host}");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body: Value = serde_json::from_str(&read_body(response).await).unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["ready"], true);
        assert_eq!(body["database"], "ok");
        assert_eq!(body["service"], "krnl-cloud");
        assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(h.request(ask(Method::HEAD, host, "/healthz")).await.status(), StatusCode::OK, "{host}");
    }
    // Writes and other paths keep their usual answers.
    assert_eq!(h.request(ask(Method::POST, HOST, "/healthz")).await.status(), StatusCode::NOT_FOUND);
    assert_eq!(h.request(ask(Method::GET, "172.19.0.2:8080", "/healthz/")).await.status(), StatusCode::NOT_FOUND);
    // An unknown workspace host never gets the control plane's health.
    let tenant = h.request(ask(Method::GET, "missing.krnlcloud.test", "/healthz")).await;
    assert_eq!(tenant.status(), StatusCode::NOT_FOUND);
    assert_eq!(read_body(tenant).await, "Workspace not found.");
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
async fn stale_callback_preserves_the_newer_flow_and_cookie() {
    let h = Harness::new();
    let older = h.flow("/login").await;
    let newer = h.flow("/login").await;
    let old_code = h.workos.code(&older, "user_old", |_| {});
    let new_code = h.workos.code(&newer, "user_new", |_| {});
    let mut stale = older.callback(&old_code);
    stale.headers_mut().insert(header::COOKIE, newer.cookie.parse().unwrap());
    let res = h.request(stale).await;
    assert_no_session(&res, StatusCode::BAD_REQUEST);
    assert!(!res.headers().contains_key(header::SET_COOKIE));
    assert_eq!(h.workos.exchanges.load(Ordering::SeqCst), 0);

    assert_eq!(h.request(newer.callback(&new_code)).await.status(), StatusCode::SEE_OTHER);
    assert_no_session(&h.request(newer.callback(&new_code)).await, StatusCode::BAD_REQUEST);
    assert_eq!(h.workos.exchanges.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn refuses_signed_wrong_issuer_client_audience_and_user() {
    let h = Harness::new();
    let default_issuer = AuthKitConfig::default_issuer(CLIENT);
    for (claim, wrong) in [
        ("iss", "https://other.example.test"),
        ("iss", default_issuer.as_str()),
        ("client_id", "client_other"),
        ("aud", "another-app"),
        ("sub", "user_bob"),
        ("sid", ""),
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

fn form_request(path: &str, cookie: &str, origin: &str, token: Option<&str>, fields: &[(&str, &str)]) -> Request {
    let mut body = url::form_urlencoded::Serializer::new(String::new());
    body.extend_pairs(fields.iter().copied());
    if let Some(token) = token {
        body.append_pair("csrf_token", token);
    }
    Request::builder()
        .method(Method::POST)
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from(body.finish()))
        .unwrap()
}

fn fixture_digest(cookie: &str) -> [u8; 32] {
    let session_key = keyed_hash(&[3; 32], b"krnl-cloud session/v1");
    let token = cookie.split_once('=').unwrap().1;
    keyed_hash(&session_key, token.as_bytes())
}

fn solo(name: &str, slug: &str) -> Value {
    json!({"display_name": name, "slug": slug, "plan": "solo", "seats": 1})
}

async fn create(h: &Harness, cookie: &str, csrf: &str, mut body: Value) -> Value {
    body["invite"] = json!(h.issue(EMAIL));
    let response = h.request(post_request("/workspaces", cookie, ORIGIN, Some(csrf), body)).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    serde_json::from_str(&read_body(response).await).unwrap()
}

fn reservation_counts(conn: &Connection) -> (i64, i64, i64, i64) {
    conn.query_row(
        "SELECT (SELECT count(*) FROM workspaces), (SELECT count(*) FROM slug_reservations),
                (SELECT count(*) FROM audit), (SELECT count(*) FROM workspace_invites WHERE used_at IS NOT NULL)",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .unwrap()
}

#[tokio::test]
async fn invite_link_binds_only_a_digest_to_sign_in_and_the_reservation_form() {
    let h = Harness::new();
    let invite = h.issue("CaseSensitive@EXAMPLE.TEST");
    let capture = |origin| post_request("/signup", "", origin, None, json!({"invite": invite}));
    assert_eq!(h.request(capture("https://outside.test")).await.status(), StatusCode::FORBIDDEN);
    let mut response = h.request(capture(ORIGIN)).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = std::mem::replace(response.body_mut(), Body::empty());
    let url: String = serde_json::from_slice(&to_bytes(body, 4096).await.unwrap()).unwrap();
    assert!(!url.contains(&invite));
    let flow = Harness::read_flow(&response, &url, true);
    let conn = h.conn();
    let digest: Vec<u8> = conn.query_row("SELECT invite_digest FROM auth_flows", [], |row| row.get(0)).unwrap();
    assert_eq!(digest, invites::digest(&invite).unwrap());
    let profile = json!({"id": "user_invited", "email": "casesensitive@example.test", "email_verified": true});
    let cookie = h.finish_flow(&flow, "user_invited", profile).await;
    let page = h.dashboard(&cookie).await;
    assert!(page.contains("Reserve a workspace"));
    assert!(!page.contains(&invite));
    assert!(!page.contains(&hex::encode(digest)));
    let fields = [("display_name", "Invited workspace"), ("slug", "invited"), ("plan", "solo"), ("seats", "1")];
    let submit = || form_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), &fields);
    assert_eq!(h.request(submit()).await.status(), StatusCode::SEE_OTHER);
    let counts = reservation_counts(&conn);
    assert_eq!(counts, (1, 1, 3, 1));
    // A second tab still has the form. Keep the validation status but do not offer another reservation.
    let mut stale = fields;
    stale[1] = ("slug", "not a slug");
    let response = h.request(form_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), &stale)).await;
    let html = ui_tests::check_page(response, StatusCode::UNPROCESSABLE_ENTITY, "same-origin").await;
    assert!(html.contains(RESERVATIONS_CLOSED) && !html.contains("Reserve workspace"));
    assert_eq!(h.request(submit()).await.status(), StatusCode::FORBIDDEN);
    assert_eq!(reservation_counts(&conn), counts);
    let page = h.dashboard(&cookie).await;
    assert!(page.contains("Invited workspace"));
    assert!(!page.contains("Reserve a workspace"));
    assert!(page.contains(r#"<li aria-current="step">Next: Checkout is unavailable."#));
    assert!(page.contains("Refresh status") && !page.contains("Review checkout"));
}

#[tokio::test]
async fn getting_started_shows_only_on_the_first_page_of_workspaces() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let first = create(&h, &cookie, csrf(&page), solo("Alice first", "alice-first")).await;
    let newer = create(&h, &cookie, csrf(&page), solo("Alice second", "alice-second")).await;
    // Both can share a second, so set the order the pages go by.
    h.conn()
        .execute("UPDATE workspaces SET created_at = created_at - 10 WHERE id = ?1", [first["id"].as_str().unwrap()])
        .unwrap();
    assert!(h.dashboard(&cookie).await.contains("Getting started"));
    // An older page holds only some of the owner's workspaces, so it cannot say where they are.
    let older = format!("/?before={}", newer["id"].as_str().unwrap());
    let response = h.request(get_request(&older, Some(&cookie))).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = read_body(response).await;
    assert!(body.contains("Alice first") && !body.contains("Alice second"), "{body}");
    assert!(!body.contains("Getting started"), "{body}");
}

#[tokio::test]
async fn a_previously_issued_mixed_case_invite_matches_the_lowercase_workos_email() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let invite = h.issue(EMAIL);
    let conn = h.conn();
    conn.execute(
        "UPDATE workspace_invites SET email = ?1 WHERE digest = ?2",
        params!["Shared@example.test", invites::digest(&invite).unwrap()],
    )
    .unwrap();
    let mut payload = solo("Name", "case-insensitive");
    payload["invite"] = json!(invite);
    let response = h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), payload)).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(reservation_counts(&conn), (1, 1, 3, 1));
}

#[tokio::test]
async fn a_legacy_non_ascii_invite_cannot_match_an_ascii_sign_in() {
    let h = Harness::new();
    let user = "user_kelvin";
    let cookie = h.signin_as(user, json!({"id":user,"email":"kelvin@example.test","email_verified":true})).await;
    let page = h.dashboard(&cookie).await;
    let invite = h.issue("kelvin@example.test");
    h.conn()
        .execute(
            "UPDATE workspace_invites SET email=?1 WHERE digest=?2",
            params!["\u{212a}elvin@example.test", invites::digest(&invite).unwrap()],
        )
        .unwrap();
    let mut payload = solo("Name", "legacy-address");
    payload["invite"] = json!(invite);
    let response = h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), payload)).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn missing_expired_revoked_used_and_wrong_email_invites_write_no_workspaces_or_audit() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    assert!(page.contains(RESERVATIONS_CLOSED));
    assert!(page.contains("support@krnl.studio"));
    assert!(!page.contains("Reserve a workspace"));
    let conn = h.conn();
    let expired = h.issue(EMAIL);
    let revoked = h.issue(EMAIL);
    let used = h.issue(EMAIL);
    for (sql, invite) in [
        ("UPDATE workspace_invites SET expires_at = 0 WHERE digest = ?1", &expired),
        ("UPDATE workspace_invites SET revoked_at = 0 WHERE digest = ?1", &revoked),
        ("UPDATE workspace_invites SET used_at = 0 WHERE digest = ?1", &used),
    ] {
        conn.execute(sql, [invites::digest(invite).unwrap()]).unwrap();
    }
    let counts = reservation_counts(&conn);
    assert_eq!(counts, (0, 0, 2, 1));
    for invite in [None, Some(expired), Some(revoked), Some(used), Some(h.issue("other@example.test"))] {
        let mut body = solo("Name", "the-slug");
        if let Some(invite) = invite {
            body["invite"] = json!(invite);
        }
        let response = h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), body)).await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(reservation_counts(&conn), counts);
    }
}

#[tokio::test]
async fn workos_must_affirm_email_verification_on_sign_in_and_refresh() {
    let h = Harness::new();
    let invite = h.issue(EMAIL);
    let conn = h.conn();
    let owner_email =
        || conn.query_row("SELECT verified_email FROM accounts", [], |row| row.get::<_, Option<String>>(0)).unwrap();
    let mut payload = solo("Name", "the-slug");
    payload["invite"] = json!(invite);
    for verified in [json!(false), json!("true"), Value::Null] {
        let mut profile = FakeWorkos::profile("user_alice");
        profile["email_verified"] = verified;
        let cookie = h.signin_as("user_alice", profile).await;
        let page = h.dashboard(&cookie).await;
        let counts = reservation_counts(&conn);
        assert_eq!(
            h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), payload.clone())).await.status(),
            StatusCode::FORBIDDEN,
        );
        assert_eq!(reservation_counts(&conn), counts);
        assert_eq!(owner_email(), None);
    }

    let cookie = h.signin("user_alice").await;
    assert_eq!(owner_email().as_deref(), Some(EMAIL));
    let page = h.dashboard(&cookie).await;
    conn.execute("UPDATE dashboard_sessions SET access_until = 0 WHERE digest = ?1", [fixture_digest(&cookie)])
        .unwrap();
    h.workos.allow_refresh(REFRESH, "user_alice", SID, ACCESS_UNTIL, "rotated");
    h.workos.refresh_grant.lock().unwrap().as_mut().unwrap().user["email_verified"] = json!(false);
    let counts = reservation_counts(&conn);
    assert_eq!(
        h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), payload)).await.status(),
        StatusCode::FORBIDDEN,
    );
    assert_eq!(h.workos.refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(owner_email(), None);
    assert_eq!(reservation_counts(&conn), counts);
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
    let mut claim = solo("Claim of Alice's slug", "alice-work");
    claim["invite"] = json!(h.issue(EMAIL));
    let response = h.request(post_request("/workspaces", &bob, ORIGIN, Some(csrf(&bob_page)), claim)).await;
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
async fn urlencoded_forms_reject_missing_foreign_and_cross_origin_csrf() {
    let h = Harness::new();
    let alice = h.signin("user_alice").await;
    let bob = h.signin("user_bob").await;
    let alice_page = h.dashboard(&alice).await;
    let bob_page = h.dashboard(&bob).await;
    let workspace = [("display_name", "Name"), ("slug", "some-slug"), ("plan", "solo"), ("seats", "1")];
    for (path, fields) in [("/workspaces", workspace.as_slice()), ("/logout", &[])] {
        for (origin, token) in [
            (ORIGIN, None),
            (ORIGIN, Some(csrf(&bob_page))),
            ("https://tenant.krnlcloud.test", Some(csrf(&alice_page))),
        ] {
            assert_eq!(
                h.request(form_request(path, &alice, origin, token, fields)).await.status(),
                StatusCode::FORBIDDEN
            );
        }
        let mut req = form_request(path, &alice, ORIGIN, Some(csrf(&alice_page)), fields);
        req.headers_mut().insert("sec-fetch-site", HeaderValue::from_static("same-site"));
        assert_eq!(h.request(req).await.status(), StatusCode::FORBIDDEN);
    }
    assert!(h.dashboard(&alice).await.contains("No workspaces yet."));
}

#[tokio::test]
async fn rejected_workspace_form_csrf_does_not_use_reservation_quota() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let invite = h.issue(EMAIL);
    let fields =
        [("display_name", "Name"), ("slug", "some-slug"), ("plan", "solo"), ("seats", "1"), ("invite", &invite)];
    let malformed = [("slug", "some-slug"), ("seats", "not-a-number")];
    let submit = |token| form_request("/workspaces", &cookie, ORIGIN, token, &fields);
    let submit_malformed = |token| form_request("/workspaces", &cookie, ORIGIN, token, &malformed);
    for token in [None, Some("invalid")] {
        assert_eq!(h.request(submit(token)).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(h.request(submit_malformed(token)).await.status(), StatusCode::FORBIDDEN);
    }
    let conn = h.conn();
    let attempts = || conn.query_row("SELECT count(*) FROM workspace_attempts", [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(attempts(), 0);
    assert_eq!(h.request(submit_malformed(Some(csrf(&page)))).await.status(), StatusCode::BAD_REQUEST);
    assert_eq!(attempts(), 1);
    assert_eq!(h.request(submit(Some(csrf(&page)))).await.status(), StatusCode::SEE_OTHER);
    assert_eq!(attempts(), 2);
}

#[tokio::test]
async fn logout_form_ends_the_local_session_before_navigating_to_workos() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let dashboard = h.request(get_request("/", Some(&cookie))).await;
    let endpoint = "https://api.workos.com/user_management/sessions/logout";
    assert_eq!(dashboard.headers()[header::CONTENT_SECURITY_POLICY], FORM_POLICY);
    let page = read_body(dashboard).await;
    let mut res = h
        .request(form_request("/logout?return_to=https://outside.test", &cookie, ORIGIN, Some(csrf(&page)), &[]))
        .await;
    let url = provider_url(&mut res, "Continue to sign out").await;
    assert_eq!(&url[..Position::AfterPath], endpoint);
    let args: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(args.len(), 2);
    assert_eq!(args["session_id"], SID);
    assert_eq!(args["return_to"], LOGOUT_RETURN);
    assert_eq!(issued_cookie(&res, SESSION_COOKIE), format!("{SESSION_COOKIE}="));
    assert!(res.headers()[header::SET_COOKIE].to_str().unwrap().ends_with("Max-Age=0"));
    let sessions: i64 = h.conn().query_row("SELECT count(*) FROM dashboard_sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(sessions, 0);
    assert!(h.dashboard(&cookie).await.contains("Sign in"));
}

#[tokio::test]
async fn a_revoked_workos_session_signs_out_when_the_access_token_expires() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let workspace = create(&h, &cookie, csrf(&page), solo("Name", "the-slug")).await;
    let path = format!("/workspaces/{}/status", workspace["id"].as_str().unwrap());
    h.workos.allow_refresh(REFRESH, "user_alice", SID, ACCESS_UNTIL, "rotated");
    h.workos.revoke();
    assert_eq!(h.request(get_request(&path, Some(&cookie))).await.status(), StatusCode::OK);
    assert_eq!(h.workos.refreshes.load(Ordering::SeqCst), 0);
    let conn = h.conn();
    assert_eq!(
        conn.execute("UPDATE dashboard_sessions SET access_until = 0 WHERE expires_at > ?1", [now()]).unwrap(),
        1
    );
    assert_eq!(h.request(get_request(&path, Some(&cookie))).await.status(), StatusCode::UNAUTHORIZED);
    assert!(h.dashboard(&cookie).await.contains("Sign in"));
    assert_eq!(h.workos.refreshes.load(Ordering::SeqCst), 1);
    let count: i64 = conn.query_row("SELECT count(*) FROM dashboard_sessions", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn a_valid_refresh_rotates_the_token_and_the_sign_in_lasts_from_then() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let conn = h.conn();
    let expires_at: i64 = conn.query_row("SELECT expires_at FROM dashboard_sessions", [], |r| r.get(0)).unwrap();
    // An hour of it is used up, so only a refresh that starts it again brings the first deadline back, or a later one.
    conn.execute("UPDATE dashboard_sessions SET access_until = 0, expires_at = expires_at - 3600", []).unwrap();
    h.workos.allow_refresh(REFRESH, "user_alice", SID, ACCESS_UNTIL, "rotated");
    let (first, second) = tokio::join!(h.dashboard(&cookie), h.dashboard(&cookie));
    for page in [first, second] {
        assert!(page.contains("Your workspaces"));
    }
    assert_eq!(h.workos.refreshes.load(Ordering::SeqCst), 1);
    let (deadline, access_until): (i64, i64) = conn
        .query_row("SELECT expires_at, access_until FROM dashboard_sessions", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!(access_until, ACCESS_UNTIL);
    assert!(deadline >= expires_at, "{deadline} is before {expires_at}");
    conn.execute("UPDATE dashboard_sessions SET access_until = 0", []).unwrap();
    h.workos.allow_refresh("rotated", "user_alice", SID, ACCESS_UNTIL, "rotated-again");
    assert!(h.dashboard(&cookie).await.contains("Your workspaces"));
    conn.execute("UPDATE dashboard_sessions SET expires_at = 0", []).unwrap();
    assert!(h.dashboard(&cookie).await.contains("Sign in"));
    assert_eq!(h.workos.refreshes.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_refresh_for_another_subject_or_workos_session_signs_out() {
    for (user, sid) in [("user_other", SID), ("user_alice", "session_other")] {
        let h = Harness::new();
        let cookie = h.signin("user_alice").await;
        let conn = h.conn();
        conn.execute("UPDATE dashboard_sessions SET access_until = 0", []).unwrap();
        h.workos.allow_refresh(REFRESH, user, sid, ACCESS_UNTIL, "rotated");
        assert!(h.dashboard(&cookie).await.contains("Sign in"));
        let count: i64 = conn.query_row("SELECT count(*) FROM dashboard_sessions", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0);
        assert_eq!(h.workos.refreshes.load(Ordering::SeqCst), 1);
    }
}

#[tokio::test]
async fn a_reservation_pending_across_logout_writes_no_workspace_or_audit_event() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let token = csrf(&page);
    let mut payload = solo("Name", "the-slug");
    let invite = h.issue(EMAIL);
    payload["invite"] = json!(invite);
    let mut request = post_request("/workspaces", &cookie, ORIGIN, Some(token), payload.clone());
    let (reading, body_polled) = tokio::sync::oneshot::channel();
    let (resume, read_body) = tokio::sync::oneshot::channel();
    *request.body_mut() = Body::from_stream(futures_util::stream::once(async move {
        reading.send(()).unwrap();
        read_body.await.unwrap();
        Ok::<_, std::convert::Infallible>(payload.to_string())
    }));
    let reservation = h.request(request);
    tokio::pin!(reservation);
    tokio::select! {
        polled = body_polled => polled.unwrap(),
        response = &mut reservation => panic!("reservation responded before reading its body: {}", response.status()),
    }
    assert_eq!(h.request(form_request("/logout", &cookie, ORIGIN, Some(token), &[])).await.status(), StatusCode::OK);
    let conn = h.conn();
    let audit: i64 = conn.query_row("SELECT count(*) FROM audit", [], |r| r.get(0)).unwrap();
    resume.send(()).unwrap();
    assert_eq!(reservation.await.status(), StatusCode::UNAUTHORIZED);
    let counts: (i64, i64, i64) = conn
        .query_row(
            "SELECT (SELECT count(*) FROM workspaces), (SELECT count(*) FROM slug_reservations),
                    (SELECT count(*) FROM audit)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(counts, (0, 0, audit));
    assert_eq!(
        conn.query_row("SELECT count(*) FROM workspace_invites WHERE used_at IS NOT NULL", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn a_dashboard_session_has_only_a_digest_and_sealed_refresh_material() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let db = h.conn();
    let (digest, envelope, auth_time, sid, access_until): (Vec<u8>, Vec<u8>, i64, String, i64) = db
        .query_row(
            "SELECT digest, refresh_ciphertext, authenticated_at, workos_sid, access_until FROM dashboard_sessions",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(auth_time, AUTH_TIME);
    assert_eq!(sid, SID);
    assert_eq!(access_until, ACCESS_UNTIL);
    assert_eq!(digest, fixture_digest(&cookie));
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
        &"a".repeat(41),
    ] {
        assert!(db::normalise_slug(invalid).is_none(), "{invalid}");
    }
}

#[tokio::test]
async fn simultaneous_reservations_across_connections_have_one_winner() {
    let h = Harness::new();
    let alice = fixture_digest(&h.signin("user_alice").await);
    let bob = fixture_digest(&h.signin("user_bob").await);
    let dbs = [ControlDb::open(&h.db_path, &[2; 32]).unwrap(), ControlDb::open(&h.db_path, &[2; 32]).unwrap()];
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let reserve = |db: ControlDb, digest: [u8; 32]| {
        let barrier = barrier.clone();
        let invite = InviteSource::Provided(invites::digest(&h.issue(EMAIL)).unwrap());
        async move {
            db.run(move |conn| {
                barrier.wait();
                db::reserve_workspace(
                    conn,
                    digest,
                    invite,
                    Admission::Invite,
                    NewWorkspace { display_name: "Name".into(), slug: "the-slug".into(), plan: Plan::Team, seats: 2 },
                    None,
                    now,
                )
            })
            .await
            .unwrap()
        }
    };
    let [first, second] = dbs;
    let results = tokio::join!(reserve(first, alice), reserve(second, bob));
    assert!(matches!(
        results,
        (Reservation::Created(_), Reservation::Taken) | (Reservation::Taken, Reservation::Created(_))
    ));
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
async fn two_concurrent_requests_for_one_invite_reserve_one_workspace() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let invite = h.issue(EMAIL);
    let reserve = |slug| {
        let mut body = solo("Name", slug);
        body["invite"] = json!(invite);
        h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), body))
    };
    let (one, two) = tokio::join!(reserve("first-slug"), reserve("second-slug"));
    let mut statuses = [one.status(), two.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::CREATED, StatusCode::FORBIDDEN]);
    assert_eq!(reservation_counts(&h.conn()), (1, 1, 3, 1));
}

#[tokio::test]
async fn reservation_failure_rolls_back_the_workspace_hold_and_invite() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let invite = h.issue(EMAIL);
    let mut payload = solo("Name", "test-slug");
    payload["invite"] = json!(invite);
    let conn = h.conn();
    conn.execute_batch(
        "CREATE TRIGGER fail_reservation_audit BEFORE INSERT ON audit WHEN new.event = 'workspace.reserved'
         BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;",
    )
    .unwrap();
    let reserve = || h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), payload.clone()));
    assert_eq!(reserve().await.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reservation_counts(&conn), (0, 0, 2, 0));
    conn.execute_batch("DROP TRIGGER fail_reservation_audit").unwrap();
    assert_eq!(reserve().await.status(), StatusCode::CREATED);
    assert_eq!(reservation_counts(&conn), (1, 1, 3, 1));
}

#[tokio::test]
async fn concurrent_reservations_obey_the_hold_cap_and_keep_the_rejected_invite_usable() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let digest = fixture_digest(&cookie);
    let barrier = Arc::new(std::sync::Barrier::new(4));
    let jobs = (0..4).map(|number| {
        let db = ControlDb::open(&h.db_path, &[2; 32]).unwrap();
        let invite = InviteSource::Provided(invites::digest(&h.issue(EMAIL)).unwrap());
        let barrier = barrier.clone();
        async move {
            let workspace = NewWorkspace {
                display_name: "Name".into(),
                slug: format!("slug-{number}"),
                plan: Plan::Solo,
                seats: 1,
            };
            db.run(move |conn| {
                barrier.wait();
                Ok((invite, db::reserve_workspace(conn, digest, invite, Admission::Invite, workspace, None, now)?))
            })
            .await
            .unwrap()
        }
    });
    let denied: Vec<_> = futures_util::future::join_all(jobs)
        .await
        .into_iter()
        .filter_map(|(invite, result)| match result {
            Reservation::Created(_) => None,
            Reservation::HoldLimit => Some(invite),
            _ => panic!("unexpected reservation result"),
        })
        .collect();
    assert_eq!(denied.len(), 1);
    let mut conn = h.conn();
    assert_eq!(reservation_counts(&conn), (3, 3, 5, 3));
    conn.execute(
        "UPDATE slug_reservations SET expires_at = 0 WHERE slug = (SELECT min(slug) FROM slug_reservations)",
        [],
    )
    .unwrap();
    assert!(matches!(
        db::reserve_workspace(
            &mut conn,
            digest,
            denied[0],
            Admission::Invite,
            NewWorkspace { display_name: "Name".into(), slug: "after-expiry".into(), plan: Plan::Solo, seats: 1 },
            None,
            now,
        )
        .unwrap(),
        Reservation::Created(_)
    ));
    assert_eq!(reservation_counts(&conn), (4, 3, 6, 4));
}

#[tokio::test]
async fn owner_and_global_rate_limits_are_atomic_across_connections() {
    let h = Harness::new();
    let alice = fixture_digest(&h.signin("user_alice").await);
    let bob = fixture_digest(&h.signin("user_bob").await);
    let at = now();
    let invite = InviteSource::Provided(invites::digest(&h.issue(EMAIL)).unwrap());
    let race = |first, second| {
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let hit = |digest| {
            let db = ControlDb::open(&h.db_path, &[2; 32]).unwrap();
            let barrier = barrier.clone();
            async move {
                db.run(move |conn| {
                    barrier.wait();
                    db::record_workspace_attempt(conn, digest, invite, Admission::Invite, || at)
                })
                .await
                .unwrap()
            }
        };
        let (one, two) = (hit(first), hit(second));
        async move {
            let race = tokio::join!(one, two);
            assert!(matches!(
                race,
                (WorkspaceAttempt::Allowed, WorkspaceAttempt::Limited)
                    | (WorkspaceAttempt::Limited, WorkspaceAttempt::Allowed)
            ));
        }
    };
    let mut conn = h.conn();
    for _ in 1..db::OWNER_ATTEMPTS {
        assert!(matches!(
            db::record_workspace_attempt(&mut conn, alice, invite, Admission::Invite, || at).unwrap(),
            WorkspaceAttempt::Allowed
        ));
    }
    race(alice, alice).await;
    conn.execute("DELETE FROM workspace_attempts", []).unwrap();
    h.signin("user_previous").await;
    for _ in 1..db::GLOBAL_ATTEMPTS {
        conn.execute(
            "INSERT INTO workspace_attempts (owner_id, attempted_at, invited)
             SELECT id, ?1, 1 FROM accounts WHERE workos_subject = 'user_previous'",
            [at],
        )
        .unwrap();
    }
    race(alice, bob).await;
    assert!(matches!(
        db::record_workspace_attempt(&mut conn, alice, invite, Admission::Invite, || at + db::ATTEMPT_WINDOW_SECS)
            .unwrap(),
        WorkspaceAttempt::Allowed
    ));
    assert_eq!(reservation_counts(&conn), (0, 0, 6, 0));
}

#[tokio::test]
async fn unsuccessful_workspace_requests_count_towards_the_rate_limit() {
    let h = Harness::new();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let reserve = || h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), solo("Name", "test")));
    for _ in 0..db::OWNER_ATTEMPTS {
        assert_eq!(reserve().await.status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(reserve().await.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(reservation_counts(&h.conn()), (0, 0, 2, 0));
}

#[tokio::test]
async fn uninvited_requests_leave_the_shared_quota_available_to_an_invited_owner() {
    let h = Harness::new();
    for number in 0..(db::GLOBAL_ATTEMPTS as u64).div_ceil(db::OWNER_ATTEMPTS as u64) {
        let cookie = h.signin(&format!("user_uninvited_{number}")).await;
        let page = h.dashboard(&cookie).await;
        let reserve =
            || h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), solo("Name", "test")));
        for _ in 0..db::OWNER_ATTEMPTS {
            assert_eq!(reserve().await.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(reserve().await.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    let cookie = h.signin("user_invited").await;
    let page = h.dashboard(&cookie).await;
    let workspace = create(&h, &cookie, csrf(&page), solo("Invited owner", "invited")).await;
    assert_eq!(workspace["slug"], "invited");
}

#[tokio::test]
async fn dashboard_pages_history_with_deterministic_owner_scoped_cursors() {
    let h = Harness::new();
    let owner = h.signin("user_alice").await;
    h.signin("user_bob").await;
    let conn = h.conn();
    let history = |number, subject: &str| {
        let id = Uuid::from_u128(number).to_string();
        conn.execute(
            "INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region, billing_state, access_state,
                                     observed_state, generation, created_at)
             SELECT ?1, id, ?2, 'solo', 1, 'sin', 'unbilled', 'deleted', 'deleted', 1, ?3
             FROM accounts WHERE workos_subject = ?4",
            params![id, format!("Workspace {number:03}"), AUTH_TIME, subject],
        )
        .unwrap();
        id
    };
    let total = db::WORKSPACE_PAGE_SIZE as u128 + 1;
    for number in 1..=total {
        history(number, "user_alice");
    }
    let foreign = history(99, "user_bob");
    let first = h.dashboard(&owner).await;
    assert_eq!(first.matches("<li>").count(), db::WORKSPACE_PAGE_SIZE);
    assert!(first.contains(&format!("Workspace {total:03}")));
    assert!(!first.contains("Workspace 001"));
    assert!(!first.contains("Workspace 099"));
    let (_, next) = first.split_once("href=\"/?before=").unwrap();
    let (cursor, _) = next.split_once('"').unwrap();
    assert_eq!(cursor, Uuid::from_u128(2).to_string());
    let second = read_body(h.request(get_request(&format!("/?before={cursor}"), Some(&owner))).await).await;
    assert_eq!(second.matches("<li>").count(), 1);
    assert!(second.contains("Workspace 001"));
    assert!(!second.contains("Older workspaces"));
    let wrong = read_body(h.request(get_request(&format!("/?before={foreign}"), Some(&owner))).await).await;
    assert!(!wrong.contains("<li>"));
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
    // There is nothing to do with one that ran out, so it leaves the list.
    let page = h.dashboard(&alice).await;
    assert!(page.contains("Assigned") && !page.contains("Expired"), "{page}");

    let next = create(&h, &alice, token, solo("Second reservation", "available-again")).await;
    assert_ne!(next["id"], abandoned["id"]);
    let mut other = solo("Other", "permanent");
    other["invite"] = json!(h.issue(EMAIL));
    let response = h.request(post_request("/workspaces", &alice, ORIGIN, Some(token), other)).await;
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
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
}

fn startup_config() -> [(&'static str, String); 9] {
    [
        ("KRNL_CLOUD_DB_KEY_HEX", "12".repeat(32)),
        ("KRNL_CLOUD_COOKIE_KEY_HEX", "34".repeat(32)),
        ("KRNL_CLOUD_CALLBACK_URL", REDIRECT.into()),
        ("KRNL_CLOUD_BASE_DOMAIN", "krnlcloud.test".into()),
        ("KRNL_CLOUD_LOGOUT_RETURN_URL", LOGOUT_RETURN.into()),
        ("KRNL_CLOUD_WORKOS_CLIENT_ID", CLIENT.into()),
        ("KRNL_CLOUD_WORKOS_ISSUER", ISSUER.into()),
        ("KRNL_WORKOS_API_KEY", "synthetic-authkit-api-key".into()),
        ("KRNL_CLOUD_DB_PATH", "control.db".into()),
    ]
}

#[test]
fn the_first_start_setting_is_1_or_unset() {
    let pairs = startup_config();
    let get = |name: &str| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
    let with =
        |value: &str| Config::read(|name| if name == "KRNL_CLOUD_INIT" { Some(value.into()) } else { get(name) });
    assert!(!Config::read(get).unwrap().init);
    assert!(with("1").unwrap().init);
    for bad in ["", "0", "true", "yes", " 1"] {
        let error = with(bad).err().unwrap();
        assert!(error.to_string().contains("KRNL_CLOUD_INIT"), "{error:#}");
    }
}

#[tokio::test]
async fn the_control_plane_starts_without_its_database_only_on_the_first_start() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    let pairs = startup_config();
    let read = |init: Option<&str>| {
        Config::read(|name| match name {
            "KRNL_CLOUD_DB_PATH" => Some(path.to_str().unwrap().into()),
            "KRNL_CLOUD_INIT" => init.map(Into::into),
            _ => pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone()),
        })
        .unwrap()
    };
    let error = router(read(None)).err().unwrap();
    assert!(format!("{error:#}").contains("KRNL_CLOUD_INIT=1"), "{error:#}");
    assert!(!path.exists(), "a refused start makes no database");
    // An empty file left on a volume is no database either.
    std::fs::write(&path, b"").unwrap();
    assert!(router(read(None)).is_err());
    assert_eq!(path.metadata().unwrap().len(), 0);

    drop(router(read(Some("1"))).unwrap());
    assert!(path.metadata().unwrap().len() > 0);
    // Once the database is there, a start needs nothing, and the setting left on changes nothing but a warning.
    drop(router(read(None)).unwrap());
    drop(router(read(Some("1"))).unwrap());
    let database = DatabaseConfig { path, key: Zeroizing::new([2; 32]) };
    assert!(!database.check_existing(false).unwrap());
    assert!(database.check_existing(true).unwrap(), "the setting left on is noticed");
}

#[test]
fn a_database_log_without_its_database_is_refused_even_on_the_first_start() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    std::fs::write(dir.path().join("control.db-wal"), b"pages from a partial restore").unwrap();
    let database = DatabaseConfig { path, key: Zeroizing::new([2; 32]) };
    assert!(database.check_existing(true).is_err());
    assert!(database.check_existing(false).is_err());
}

#[test]
fn startup_requires_config_and_an_exact_https_callback() {
    let pairs = startup_config();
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
    let callback = parse_callback(REDIRECT).unwrap();
    for bad in [
        ORIGIN,
        "http://app.krnlcloud.test/",
        "blob:https://app.krnlcloud.test/signed-out",
        "https://other.example.test/",
        "https://user@app.krnlcloud.test/",
        "https://app.krnlcloud.test/?next=//other.example.test",
        "https://app.krnlcloud.test/#fragment",
    ] {
        assert!(parse_logout_return(bad, &callback).is_err());
    }
}

#[test]
fn provisioning_startup_requires_complete_provider_config() {
    let mut values: HashMap<_, _> = startup_config().into_iter().collect();
    values.extend([
        ("KRNL_CLOUD_DODO_MODE", "test".into()),
        ("KRNL_CLOUD_DODO_TEST_BASE_URL", "https://test.dodopayments.com".into()),
        ("KRNL_CLOUD_DODO_TEST_API_KEY", "dodo_test_synthetic".into()),
        ("KRNL_CLOUD_DODO_TEST_WEBHOOK_SECRET", "whsec_dGVzdA==".into()),
        ("KRNL_CLOUD_DODO_TEST_SOLO_PRODUCT_ID", "pdt_solo".into()),
        ("KRNL_CLOUD_DODO_TEST_TEAM_PRODUCT_ID", "pdt_team".into()),
    ]);
    let read = |values: &HashMap<&str, String>| {
        let get = |name: &str| values.get(name).cloned();
        Config::read(get)?.with_stock_provisioning(get)
    };
    assert!(read(&values).unwrap().provisioning.is_none());

    values.extend([
        ("KRNL_CLOUD_ESCROW_KEY", "42".repeat(32)),
        ("KRNL_CLOUD_ESCROW_RECOVERY_PUBLIC_KEY", format!("09{}", "00".repeat(31))),
        ("KRNL_CLOUD_ESCROW_S3_ENDPOINT", "https://escrow.example".into()),
        ("KRNL_CLOUD_ESCROW_S3_BUCKET", "test-escrow".into()),
        ("KRNL_CLOUD_ESCROW_S3_ACCESS_KEY_ID", "synthetic-id".into()),
        ("KRNL_CLOUD_ESCROW_S3_SECRET_ACCESS_KEY", "synthetic-key".into()),
    ]);
    let providers = [
        ("KRNL_CLOUD_FLY_TOKEN", "synthetic-fly-token".into()),
        ("KRNL_CLOUD_FLY_ORG", "paid".into()),
        ("KRNL_CLOUD_FLY_IMAGE_DIGEST", format!("registry.fly.io/krnl-serve@sha256:{}", "a".repeat(64))),
        ("KRNL_CLOUD_FLY_GATEWAY_NETWORK", "gateway".into()),
        ("KRNL_CLOUD_CLOUDFLARE_ACCOUNT_ID", "a".repeat(32)),
        ("KRNL_CLOUD_CLOUDFLARE_TOKEN", "synthetic-cloudflare-token".into()),
    ];
    values.extend(providers.clone());
    assert!(read(&values).unwrap().provisioning.is_some());
    for (name, value) in providers {
        values.remove(name);
        let error = read(&values).err().expect("startup must reject the missing setting");
        assert!(
            matches!(error.downcast_ref::<providers::Error>(), Some(providers::Error::Config(key)) if *key == name)
        );
        values.insert(name, value);
    }
}

#[tokio::test]
async fn migration_preserves_gateway_records_and_adds_invites() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    let key = [2; 32];
    let conn = krnl_store::open_encrypted_connection(&path, &key).unwrap();
    for sql in [
        include_str!("../migrations/001-control.sql"),
        include_str!("../migrations/002-workos-session.sql"),
        include_str!("../migrations/005-resources.sql"),
    ] {
        conn.execute_batch(sql).unwrap();
    }
    conn.pragma_update(None, "application_id", 0x4b434c44).unwrap();
    conn.pragma_update(None, "user_version", 3).unwrap();
    conn.execute("INSERT INTO accounts VALUES ('account', 'user_alice', 0)", []).unwrap();
    conn.execute(
        "INSERT INTO workspaces (id, owner_id, display_name, plan, seats, region,
                                 billing_state, access_state, observed_state, generation, created_at)
         VALUES ('workspace', 'account', 'Workspace', 'solo', 1, 'sin',
                 'unbilled', 'pending_checkout', 'unprovisioned', 1, 0)",
        [],
    )
    .unwrap();
    conn.execute("INSERT INTO resources (workspace_id, fly_app_id) VALUES ('workspace', 'app')", []).unwrap();
    drop(conn);

    let db = ControlDb::open(&path, &key).unwrap();
    db.run(|conn| {
        let app: String = conn.query_row("SELECT fly_app_id FROM resources", [], |row| row.get(0))?;
        let invites: i64 = conn.query_row("SELECT count(*) FROM workspace_invites", [], |row| row.get(0))?;
        let attempts: i64 = conn.query_row("SELECT count(*) FROM workspace_attempts", [], |row| row.get(0))?;
        assert_eq!((app.as_str(), invites, attempts), ("app", 0, 0));
        Ok(())
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn migration_expires_sessions_without_verified_workos_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("control.db");
    let key = [2; 32];
    let conn = krnl_store::open_encrypted_connection(&path, &key).unwrap();
    conn.execute_batch(include_str!("../migrations/001-control.sql")).unwrap();
    conn.pragma_update(None, "application_id", 0x4b434c44).unwrap();
    conn.pragma_update(None, "user_version", 1).unwrap();
    conn.execute("INSERT INTO accounts VALUES ('account', 'user_alice', ?1)", [AUTH_TIME]).unwrap();
    let digest = [1u8; 32];
    conn.execute(
        "INSERT INTO dashboard_sessions VALUES (?1, 'account', x'00', ?2, ?3)",
        params![digest, AUTH_TIME, ACCESS_UNTIL],
    )
    .unwrap();
    drop(conn);

    let db = ControlDb::open(&path, &key).unwrap();
    db.run(move |conn| {
        let sessions: i64 = conn.query_row("SELECT count(*) FROM dashboard_sessions", [], |r| r.get(0))?;
        let subject: String = conn.query_row("SELECT workos_subject FROM accounts", [], |r| r.get(0))?;
        assert_eq!(sessions, 0);
        assert_eq!(subject, "user_alice");
        Ok(())
    })
    .await
    .unwrap();
}

#[test]
fn freshness_checks_signed_auth_time() {
    let window = Duration::from_secs(300);
    assert!(require_fresh_sign_in(Some(700), 1000, window).is_ok());
    assert!(require_fresh_sign_in(Some(699), 1000, window).is_err());
    assert!(require_fresh_sign_in(Some(1001), 1000, window).is_err());
    assert!(require_fresh_sign_in(None, 1000, window).is_err());
}

#[tokio::test]
async fn the_owner_gets_export_and_delete_buttons_for_their_own_workspace_only() {
    let h = Harness::new();
    let alice = h.signin("user_alice").await;
    let bob = h.signin("user_bob").await;
    let page = h.dashboard(&alice).await;
    let workspace = create(&h, &alice, csrf(&page), solo("<Alice & co>", "alice-data")).await;
    let id = workspace["id"].as_str().unwrap();
    let path = format!("/workspaces/{id}/manage");
    // An unpaid reservation has no assigned slug, so neither export nor delete could act on it.
    assert!(!h.dashboard(&alice).await.contains("Export or delete"));
    assert_eq!(h.request(get_request(&path, Some(&alice))).await.status(), StatusCode::NOT_FOUND);
    // Through checkout, as the billing worker leaves it.
    h.conn().execute("UPDATE workspaces SET slug = 'alice-data', access_state = 'active' WHERE id = ?1", [id]).unwrap();
    assert!(h.dashboard(&alice).await.contains(&format!(r#"<a href="{path}">Export or delete</a>"#)));

    let response = h.request(get_request(&path, Some(&alice))).await;
    assert_eq!(response.status(), StatusCode::OK);
    let csp = response.headers()[header::CONTENT_SECURITY_POLICY].to_str().unwrap().to_owned();
    assert!(
        csp.contains("script-src 'self'") && csp.contains("connect-src 'self'") && csp.contains("form-action 'none'")
    );
    assert!(!csp.contains("unsafe"));
    let html = read_body(response).await;
    assert!(html.contains("&lt;Alice &amp; co&gt;") && !html.contains("<Alice"));
    assert!(html.contains("<code>alice-data</code>"));
    assert!(html.contains("Deleting cannot be undone") && html.contains("cancels any export"));
    assert!(html.contains(&format!(r#"data-workspace="{id}""#)));
    let token = html.split_once(r#"data-csrf=""#).unwrap().1.split('"').next().unwrap();
    assert_eq!(token, csrf(&h.dashboard(&alice).await));
    assert!(html.contains(r#"<script src="/workspace-manage.js" defer></script>"#));

    // Someone else's workspace, or no session, gets nothing about it.
    let foreign = h.request(get_request(&path, Some(&bob))).await;
    assert_eq!(foreign.status(), StatusCode::NOT_FOUND);
    assert!(!read_body(foreign).await.contains("alice-data"));
    let signed_out = h.request(get_request(&path, None)).await;
    assert_eq!(signed_out.status(), StatusCode::SEE_OTHER);
    assert_eq!(signed_out.headers()[header::LOCATION], "/login");
    let missing = format!("/workspaces/{}/manage", Uuid::new_v4());
    assert_eq!(h.request(get_request(&missing, Some(&alice))).await.status(), StatusCode::NOT_FOUND);

    // The script calls the endpoints that keep the checks, with the CSRF header they require.
    let script = h.request(get_request("/workspace-manage.js", None)).await;
    assert_eq!(script.status(), StatusCode::OK);
    assert_eq!(script.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
    let script = read_body(script).await;
    for needed in [
        "'X-CSRF-Token': csrf",
        "post('/export')",
        "post('/delete', { confirm_slug: confirmSlug })",
        "/reauth",
        // Delete waits while an export is being made, since deleting would cancel it.
        "if (exporting)",
    ] {
        assert!(script.contains(needed), "{needed}");
    }
    assert!(!script.contains("innerHTML"));
}

#[tokio::test]
async fn the_form_starts_on_the_plan_that_was_pressed() {
    let h = Harness::admitting(Admission::Open);
    let session = h.signin("user_alice").await;
    let starts_on = |page: &str| {
        let on = |plan| page.contains(&format!(r#"name="plan" value="{plan}" checked"#));
        assert_ne!(on("solo"), on("team"), "{page}");
        if on("team") {
            "team"
        } else {
            "solo"
        }
    };
    assert_eq!(starts_on(&h.dashboard(&session).await), "solo");
    for plan in ["team", "solo"] {
        let pressed = h.request(get_request(&format!("/signup?plan={plan}"), None)).await;
        assert_eq!(pressed.status(), StatusCode::SEE_OTHER);
        let choice = issued_cookie(&pressed, PLAN_COOKIE);
        assert_eq!(starts_on(&h.dashboard(&format!("{session}; {choice}")).await), plan);
    }
    // Anything else in the address is not remembered, and sign-up goes on.
    let other = h.request(get_request("/signup?plan=%3Cb%3E", None)).await;
    assert_eq!(other.status(), StatusCode::SEE_OTHER);
    assert_eq!(other.headers().get_all(header::SET_COOKIE).iter().count(), 1);
    assert_eq!(starts_on(&h.dashboard(&format!("{session}; {PLAN_COOKIE}=enterprise")).await), "solo");
}

#[tokio::test]
async fn open_sign_up_lets_a_verified_owner_reserve_without_an_invite() {
    let h = Harness::admitting(Admission::Open);
    let landing = read_body(h.request(get_request("/", None)).await).await;
    assert!(landing.contains(r#"<a href="/signup?plan=solo">Start with Solo</a>"#), "{landing}");
    assert!(!landing.contains(RESERVATIONS_CLOSED));

    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    assert!(page.contains("Reserve a workspace"), "{page}");
    let fields = [("display_name", "Alice workspace"), ("slug", "alice"), ("plan", "solo"), ("seats", "1")];
    let response = h.request(form_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), &fields)).await;
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let conn = h.conn();
    // A workspace and its hold, with no invite behind it and none used up.
    assert_eq!(reservation_counts(&conn), (1, 1, 3, 0));
    let invite: Option<String> =
        conn.query_row("SELECT invite_id FROM slug_reservations", [], |row| row.get(0)).unwrap();
    assert_eq!(invite, None);
    assert!(h.dashboard(&cookie).await.contains("Alice workspace"));
}

#[tokio::test]
async fn open_sign_up_still_uses_a_valid_invite_and_refuses_a_malformed_one() {
    let h = Harness::admitting(Admission::Open);
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    let conn = h.conn();
    let mut payload = solo("Name", "malformed");
    payload["invite"] = json!("not-an-invite");
    let response = h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), payload)).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(reservation_counts(&conn).0, 0);

    create(&h, &cookie, csrf(&page), solo("Name", "with-invite")).await;
    let invite: Option<String> =
        conn.query_row("SELECT invite_id FROM slug_reservations", [], |row| row.get(0)).unwrap();
    assert!(invite.is_some());
    assert_eq!(reservation_counts(&conn).3, 1);
}

#[tokio::test]
async fn open_sign_up_needs_a_verified_email() {
    let h = Harness::admitting(Admission::Open);
    let mut profile = FakeWorkos::profile("user_alice");
    profile["email_verified"] = json!(false);
    let cookie = h.signin_as("user_alice", profile).await;
    let page = h.dashboard(&cookie).await;
    assert!(!page.contains("Reserve a workspace"));
    assert!(page.contains(VERIFY_EMAIL), "{page}");
    let conn = h.conn();
    let counts = reservation_counts(&conn);
    let response =
        h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), solo("Name", "unverified"))).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(reservation_counts(&conn), counts);
}

#[tokio::test]
async fn open_sign_up_attempts_never_use_up_the_global_limit_for_invites() {
    let h = Harness::admitting(Admission::Open);
    h.signin("user_previous").await;
    let alice = fixture_digest(&h.signin("user_alice").await);
    let at = now();
    let mut conn = h.conn();
    // Other accounts have made a minute's worth of attempts without an invite.
    for _ in 0..db::GLOBAL_OPEN_ATTEMPTS {
        conn.execute(
            "INSERT INTO workspace_attempts (owner_id, attempted_at, invited, without_invite)
             SELECT id, ?1, 0, 1 FROM accounts WHERE workos_subject = 'user_previous'",
            [at],
        )
        .unwrap();
    }
    assert!(matches!(
        db::record_workspace_attempt(&mut conn, alice, InviteSource::Session, Admission::Open, || at).unwrap(),
        WorkspaceAttempt::Limited
    ));
    // Someone with an invite still gets through.
    let invite = InviteSource::Provided(invites::digest(&h.issue(EMAIL)).unwrap());
    assert!(matches!(
        db::record_workspace_attempt(&mut conn, alice, invite, Admission::Open, || at).unwrap(),
        WorkspaceAttempt::Allowed
    ));
    // And the other way round: a full invited minute does not stop open sign-up.
    conn.execute("DELETE FROM workspace_attempts", []).unwrap();
    for _ in 0..db::GLOBAL_ATTEMPTS {
        conn.execute(
            "INSERT INTO workspace_attempts (owner_id, attempted_at, invited)
             SELECT id, ?1, 1 FROM accounts WHERE workos_subject = 'user_previous'",
            [at],
        )
        .unwrap();
    }
    assert!(matches!(
        db::record_workspace_attempt(&mut conn, alice, InviteSource::Session, Admission::Open, || at).unwrap(),
        WorkspaceAttempt::Allowed
    ));
}

#[tokio::test]
async fn under_open_sign_up_refused_requests_leave_the_open_limit_to_verified_owners() {
    let h = Harness::admitting(Admission::Open);
    // Accounts without a verified email are refused, as often as the per-owner limit lets them.
    for number in 0..(db::GLOBAL_OPEN_ATTEMPTS as u64).div_ceil(db::OWNER_ATTEMPTS as u64) {
        let subject = format!("user_unverified_{number}");
        let mut profile = FakeWorkos::profile(&subject);
        profile["email_verified"] = json!(false);
        let cookie = h.signin_as(&subject, profile).await;
        let page = h.dashboard(&cookie).await;
        let reserve =
            || h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), solo("Name", "test")));
        for _ in 0..db::OWNER_ATTEMPTS {
            assert_eq!(reserve().await.status(), StatusCode::FORBIDDEN);
        }
        assert_eq!(reserve().await.status(), StatusCode::TOO_MANY_REQUESTS);
    }
    // A verified owner without an invite still gets through.
    let cookie = h.signin("user_verified").await;
    let page = h.dashboard(&cookie).await;
    let response =
        h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), solo("Open", "open-owner"))).await;
    assert_eq!(response.status(), StatusCode::CREATED);
}

#[tokio::test]
async fn open_sign_up_stops_at_the_global_cap_on_unpaid_holds() {
    let h = Harness::admitting(Admission::Open);
    h.signin("user_bob").await;
    let conn = h.conn();
    // Fill the cap with someone else's unpaid holds made without an invite.
    let owner: String = conn.query_row("SELECT id FROM accounts", [], |row| row.get(0)).unwrap();
    let cookie = h.signin("user_alice").await;
    let page = h.dashboard(&cookie).await;
    for n in 0..db::MAX_OPEN_HOLDS {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO workspaces
                 (id, owner_id, display_name, plan, seats, region, billing_state, access_state, observed_state, generation, created_at)
             VALUES (?1, ?2, 'Held', 'solo', 1, 'sin', 'unbilled', 'pending_checkout', 'unprovisioned', 1, ?3)",
            params![id, owner, now()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO slug_reservations (slug, workspace_id, expires_at) VALUES (?1, ?2, ?3)",
            params![format!("held-{n}"), id, now() + db::RESERVATION_SECS],
        )
        .unwrap();
    }
    let counts = reservation_counts(&conn);
    let response =
        h.request(post_request("/workspaces", &cookie, ORIGIN, Some(csrf(&page)), solo("Name", "one-more"))).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(reservation_counts(&conn), counts);
    // An invite is not held back by the cap.
    create(&h, &cookie, csrf(&page), solo("Name", "invited")).await;
}

#[test]
fn sign_up_is_invite_only_unless_set_to_open() {
    let pairs = startup_config();
    let with = |value: Option<&'static str>| {
        let get = |name: &str| match (name, value) {
            ("KRNL_CLOUD_SIGNUP", value) => value.map(str::to_owned),
            _ => pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone()),
        };
        Config::read(get).map(|config| config.admission)
    };
    assert_eq!(with(None).unwrap(), Admission::Invite);
    assert_eq!(with(Some("invite")).unwrap(), Admission::Invite);
    assert_eq!(with(Some("open")).unwrap(), Admission::Open);
    assert!(with(Some("Open")).is_err());
}

#[test]
fn trials_need_a_card_while_no_worker_runs_to_end_one() {
    let mut pairs = startup_config().to_vec();
    let read = |pairs: &[(&str, String)]| {
        Config::read(|name| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone()))
    };
    assert!(!read(&pairs).unwrap().trials.open);
    pairs.push(("KRNL_CLOUD_TRIAL", "open".into()));
    assert!(!read(&pairs).unwrap().trials.open);
    // A bad value stops the start even so.
    pairs.last_mut().unwrap().1 = "free".into();
    assert!(read(&pairs).err().unwrap().to_string().contains("KRNL_CLOUD_TRIAL"));
}

#[path = "ais/tests.rs"]
mod spaces;
#[path = "people/integration.rs"]
mod team_access;
#[path = "ui/tests.rs"]
pub(crate) mod ui_tests;
