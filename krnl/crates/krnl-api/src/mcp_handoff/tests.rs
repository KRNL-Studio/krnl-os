//! Native-only routes: no hosted twin to compare against. Each case drives the real router, as the connect
//! page in a browser and the app's window call it (hub/desktop/authkit.tsx).

use super::*;
use crate::functions::{agent_api::tests::World, fields, str_of};
use crate::Identity;
use axum::body::Body;
use axum::http::Method;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::{stream, StreamExt};
use krnl_store::test_support::{test_dir, TempDir};
use krnl_store::Store;
use sha2::{Digest, Sha256};
use tower::ServiceExt;

const ORIGIN: &str = "http://127.0.0.1:12345";
const REDIRECT: &str = "http://127.0.0.1:45678/callback";

fn client_id() -> String {
    format!("atlas_client_{}", "a".repeat(43))
}

/// A request as an MCP client makes it, written as `/api/mcp/authorize` sends it on.
fn search() -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .append_pair("response_type", "code")
        .append_pair("client_id", &client_id())
        .append_pair("redirect_uri", REDIRECT)
        .append_pair("code_challenge", &"C".repeat(43))
        .append_pair("code_challenge_method", "S256")
        .append_pair("scope", "read write")
        .append_pair("state", "the client's own")
        .append_pair("resource", &format!("{ORIGIN}/api/mcp"))
        .finish()
}

type Opened = Arc<std::sync::Mutex<Vec<String>>>;

fn core(opener: Option<bool>) -> (TempDir, Arc<App>, Opened) {
    let (dir, mut app) = bare();
    let opened = Opened::default();
    if let Some(shows) = opener {
        let seen = opened.clone();
        app.install_window_opener(move |path| {
            seen.lock().unwrap().push(path);
            std::future::ready(shows)
        });
    }
    (dir, Arc::new(app), opened)
}

/// A core with its MCP client registered and no window opener yet.
fn bare() -> (TempDir, App) {
    let dir = test_dir("krnl-mcp-handoff-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[7; 32]).unwrap();
    let identity =
        Identity { token_identifier: format!("local|{}", store.device()), name: "Native".into(), email: String::new() };
    let app = App::new(store, identity, None);
    app.port.set(12345).unwrap();
    app.set_mcp_origin(ORIGIN);
    app.store
        .write(|w| {
            w.insert(
                Table::McpClients,
                fields(json!({
                    "clientId": client_id(), "name": "Test client", "redirectUris": [REDIRECT], "createdAt": now_ms(),
                })),
            )
        })
        .unwrap();
    (dir, app)
}

async fn send(app: &Arc<App>, method: Method, uri: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
    let mut req = axum::http::Request::builder().method(method).uri(uri);
    if !headers.iter().any(|(key, _)| key.eq_ignore_ascii_case("host")) {
        req = req.header("host", "127.0.0.1:12345");
    }
    for (key, value) in headers {
        req = req.header(*key, *value);
    }
    let res = crate::router(app.clone()).oneshot(req.body(Body::from(body.to_owned())).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    assert!(res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    if res.headers().get(header::CONTENT_TYPE).is_some_and(|t| t == "application/json") {
        assert_eq!(res.headers().get(header::CACHE_CONTROL).unwrap(), "no-store", "{uri}");
    }
    let bytes = axum::body::to_bytes(res.into_body(), 64 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into())))
}

/// The connect page in the browser: no token, its own origin, JSON.
async fn hand_over(app: &Arc<App>, search: &str) -> (u16, Value) {
    let body = json!({ "search": search }).to_string();
    send(app, Method::POST, PATH, &[("origin", ORIGIN), ("content-type", "application/json")], &body).await
}

async fn handed_id(app: &Arc<App>) -> String {
    let (status, body) = hand_over(app, &format!("?{}", search())).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["ok"], json!(true));
    body["id"].as_str().unwrap().to_owned()
}

async fn poll(app: &Arc<App>, id: &str) -> (u16, Value) {
    send(app, Method::GET, &format!("{PATH}/poll"), &[(POLL_HEADER, id)], "").await
}

/// The app's window: its launch token.
fn bearer(app: &App) -> String {
    format!("Bearer {}", app.token)
}

async fn pending(app: &Arc<App>) -> (u16, Value) {
    send(app, Method::GET, PATH, &[("authorization", &bearer(app))], "").await
}

async fn review_id(app: &Arc<App>) -> String {
    let (status, body) = pending(app).await;
    assert_eq!(status, 200);
    body["review"].as_str().unwrap().to_owned()
}

async fn decide(app: &Arc<App>, review: &str, decision: Value) -> (u16, Value) {
    let auth = bearer(app);
    let headers = [("authorization", auth.as_str()), ("content-type", "application/json")];
    send(app, Method::POST, &format!("{PATH}/{review}/done"), &headers, &decision.to_string()).await
}

async fn deny(app: &Arc<App>, review: &str) -> (u16, Value) {
    decide(app, review, json!({ "decision": "deny" })).await
}

async fn collected(app: &Arc<App>, review: &str) -> (u16, Value) {
    send(app, Method::GET, &format!("{PATH}/{review}/done"), &[("authorization", &bearer(app))], "").await
}

fn patch_registration(app: &App, patch: Value) {
    app.store
        .write(|w| {
            let row = w.first(Table::McpClients, &[("clientId", json!(client_id()))])?.unwrap();
            w.patch(Table::McpClients, str_of(&row, "_id"), fields(patch))
        })
        .unwrap();
}

fn records(app: &App, table: Table) -> usize {
    app.store
        .read(|r| Ok(crate::access::take(r.scan(table, &[], krnl_store::Order::Asc, None)?, 10, |_| true).len()))
        .unwrap()
}

fn replace_param(name: &str, value: &str) -> String {
    let search = search();
    let pairs =
        url::form_urlencoded::parse(search.as_bytes()).map(|(k, v)| if k == name { (k, value.into()) } else { (k, v) });
    url::form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish()
}

fn refused(status: u16, code: &str, message: &str) -> (u16, Value) {
    (status, json!({ "error": { "code": code, "message": message } }))
}

fn waiting() -> (u16, Value) {
    (200, json!({ "state": "waiting" }))
}

fn is_gone() -> (u16, Value) {
    (404, json!({ "state": "gone" }))
}

#[test]
fn an_answer_goes_back_to_an_apps_own_address_as_it_does_to_any_other() {
    let app = "cursor://anysphere.cursor-mcp/oauth/callback";
    let to = callback(app, Some("a b"), Some("the-code"), ORIGIN).unwrap();
    assert_eq!(to, format!("{app}?code=the-code&state=a+b&iss=http%3A%2F%2F127.0.0.1%3A12345"));
    let request = replace_param("redirect_uri", app);
    assert_eq!(parse_request(&request).unwrap().0["redirectUri"], app);
    assert!(parse_request(&request.replace("S256", "plain")).is_none());
    assert!(parse_request(&replace_param("redirect_uri", "vscode://anysphere.cursor-mcp/oauth/callback")).is_none());
}

#[tokio::test]
async fn a_handed_over_request_has_separate_credentials_and_a_repeatable_answer() {
    let (_app_dir, app, opened) = core(Some(true));
    let id = handed_id(&app).await;
    assert_eq!(id.len(), 43);
    assert!(is_secret(&id, ""), "{id}");
    assert_eq!(poll(&app, &id).await, waiting());
    let (status, current) = pending(&app).await;
    assert_eq!(status, 200);
    assert!(current.get("id").is_none());
    assert_eq!(current["search"], format!("?{}", search()));
    let review = current["review"].as_str().unwrap();
    assert!(is_secret(review, ""));
    assert_ne!(review, id);
    assert_eq!(*opened.lock().unwrap(), vec![format!("/connect/mcp#review-mcp={review}")]);
    assert_eq!(poll(&app, review).await, is_gone());
    assert_eq!(deny(&app, &id).await, refused(404, "gone", GONE));
    assert_ne!(send(&app, Method::GET, &format!("{PATH}/{id}"), &[(POLL_HEADER, "1")], "").await.0, 200);
    let to = format!("{REDIRECT}?error=access_denied&state=the+client%27s+own&iss=http%3A%2F%2F127.0.0.1%3A12345");
    assert_eq!(deny(&app, review).await, (200, json!({ "ok": true })));
    // Answered: the window has nothing more to answer, and a second answer is refused.
    assert_eq!(pending(&app).await, (200, Value::Null));
    assert_eq!(deny(&app, review).await, refused(409, "answered", "This request has been answered already."));
    for _ in 0..2 {
        assert_eq!(poll(&app, &id).await, (200, json!({ "state": "done", "to": to })));
    }
}

#[tokio::test]
async fn only_a_page_of_the_cores_own_origin_can_hand_a_request_over() {
    let (_app_dir, app, opened) = core(Some(true));
    let body = json!({ "search": search() }).to_string();
    let forbidden = refused(403, "forbidden", "Open this request from the page KRNL OS showed you.");
    for origin in [
        None,
        Some("null"),
        Some("http://evil.example"),
        Some("http://localhost:12345"),
        Some("http://127.0.0.1:12346"),
        Some("http://127.0.0.1:12345/"),
    ] {
        let mut headers = vec![("content-type", "application/json")];
        headers.extend(origin.map(|o| ("origin", o)));
        assert_eq!(send(&app, Method::POST, PATH, &headers, &body).await, forbidden, "{origin:?}");
    }
    // A form or a plain-text body is what another site could send without asking first.
    for content_type in
        [None, Some("text/plain"), Some("application/x-www-form-urlencoded"), Some("multipart/form-data")]
    {
        let mut headers = vec![("origin", ORIGIN)];
        headers.extend(content_type.map(|c| ("content-type", c)));
        assert_eq!(
            send(&app, Method::POST, PATH, &headers, &body).await,
            refused(415, "bad_request", "Send the request as JSON."),
            "{content_type:?}"
        );
    }
    let headers = [("origin", ORIGIN), ("content-type", "Application/JSON; charset=utf-8")];
    assert_eq!(send(&app, Method::POST, PATH, &headers, &body).await.0, 200);
    assert_eq!(opened.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_core_with_no_window_says_to_open_the_request_in_the_app() {
    let (_app_dir, app, _) = core(None);
    assert_eq!(hand_over(&app, &search()).await, refused(503, "unavailable", NO_SHELL));
    assert_eq!(pending(&app).await, (200, Value::Null));
    // A shell whose window has gone keeps nothing waiting.
    let (_app_dir, app, opened) = core(Some(false));
    assert_eq!(hand_over(&app, &search()).await, refused(503, "unavailable", NO_WINDOW));
    assert_eq!(opened.lock().unwrap().len(), 1);
    assert_eq!(pending(&app).await, (200, Value::Null));
}

#[tokio::test]
async fn a_window_opener_that_panics_frees_the_request_for_the_next_start() {
    let (_app_dir, mut app) = bare();
    app.install_window_opener(|path: String| async move {
        assert!(path.is_empty(), "the shell's opener panicked");
        true
    });
    let app = Arc::new(app);
    assert_eq!(hand_over(&app, &search()).await, refused(503, "unavailable", NO_WINDOW));
    assert_eq!(pending(&app).await, (200, Value::Null));
    // A second start is not told to finish a connection no window ever showed.
    assert_eq!(hand_over(&app, &search()).await, refused(503, "unavailable", NO_WINDOW));
}

#[tokio::test]
async fn a_request_the_connect_page_would_refuse_is_refused() {
    let (_app_dir, app, opened) = core(Some(true));
    let without = |name: &str| {
        let pairs: Vec<(String, String)> =
            url::form_urlencoded::parse(search().as_bytes()).into_owned().filter(|(k, _)| k != name).collect();
        url::form_urlencoded::Serializer::new(String::new()).extend_pairs(&pairs).finish()
    };
    let invalid = refused(400, "bad_request", INVALID);
    for bad in [
        String::new(),
        format!("{}&state=twice", search()),
        format!("{}&{}", search(), search()),
        replace_param("client_id", "atlas_client_short"),
        replace_param("client_id", &format!("atlas_key_{}", "a".repeat(43))),
        replace_param("redirect_uri", "https://client.test/cb#fragment"),
        replace_param("redirect_uri", "http://client.test/cb"),
        replace_param("redirect_uri", "javascript:alert(1)"),
        without("redirect_uri"),
        replace_param("code_challenge", &"C".repeat(42)),
        replace_param("code_challenge", &format!("{}=", "C".repeat(42))),
        replace_param("response_type", "token"),
        without("response_type"),
        replace_param("code_challenge_method", "plain"),
        replace_param("scope", &"a".repeat(1001)),
        replace_param("state", &"s".repeat(1025)),
        replace_param("resource", "http://127.0.0.1:12345/api/other"),
        replace_param("resource", "http://127.0.0.1:12345/api/mcp?x=1"),
        replace_param("resource", "not a url"),
        format!("{}&pad={}", search(), "p".repeat(8192)),
    ] {
        assert_eq!(hand_over(&app, &bad).await, invalid, "{bad}");
    }
    // The body is the search and nothing else.
    let headers = [("origin", ORIGIN), ("content-type", "application/json")];
    for body in [
        String::new(),
        "[]".into(),
        json!({}).to_string(),
        json!({ "search": 1 }).to_string(),
        json!([search()]).to_string(),
        format!(r#"{{"search":"{}","search":"{}"}}"#, search(), search()),
        json!({ "search": search(), "decision": "approve" }).to_string(),
        json!({ "search": search(), "id": "mine" }).to_string(),
    ] {
        assert_eq!(send(&app, Method::POST, PATH, &headers, &body).await, invalid, "{body}");
    }
    assert_eq!(send(&app, Method::POST, PATH, &headers, &"x".repeat(START_BODY + 1)).await.0, 413);
    assert!(opened.lock().unwrap().is_empty());
    // What it may leave out: the state, the scope and the resource.
    for fine in [without("state"), without("scope"), without("resource"), replace_param("resource", "")] {
        let (_app_dir, app, _) = core(Some(true));
        assert_eq!(hand_over(&app, &fine).await.0, 200, "{fine}");
    }
    let (_app_dir, app, _) = core(Some(true));
    assert_eq!(hand_over(&app, &replace_param("state", &"s".repeat(1024))).await.0, 200);
}

#[tokio::test]
async fn the_reply_preserves_the_registered_redirect_query_and_long_state() {
    let (_app_dir, app, _) = core(Some(true));
    let redirect = format!("{REDIRECT}?keep=one&code=old&keep=two&state=old&iss=old&error=old&next=%2F");
    patch_registration(&app, json!({ "redirectUris": [redirect] }));
    let long = "ś".repeat(1024);
    let search = replace_param("redirect_uri", &redirect);
    let search = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(url::form_urlencoded::parse(search.as_bytes()).filter(|(k, _)| k != "state"))
        .append_pair("state", &long)
        .finish();
    let (_, body) = hand_over(&app, &search).await;
    let id = body["id"].as_str().unwrap();
    let review = review_id(&app).await;
    let auth = bearer(&app);
    let done = format!("{PATH}/{review}/done");
    let headers = [("authorization", auth.as_str()), ("content-type", "application/json")];
    for body in ["", "{}", r#"{"decision":"deny","to":"https://elsewhere.test"}"#, r#"["deny"]"#] {
        assert_eq!(send(&app, Method::POST, &done, &headers, body).await.0, 400, "{body}");
    }
    assert_eq!(send(&app, Method::POST, &done, &headers, &" ".repeat(DONE_BODY + 1)).await.0, 413);
    assert_eq!(poll(&app, id).await, waiting());
    assert_eq!(deny(&app, &review).await.0, 200);
    let (_, body) = poll(&app, id).await;
    let to = body["to"].as_str().unwrap();
    assert!(to.starts_with(&format!("{REDIRECT}?keep=one&keep=two&next=%2F&error=access_denied&state=")));
    assert!(to.len() > 2048);
    let url = Url::parse(to).unwrap();
    assert_eq!(url.query_pairs().find(|(k, _)| k == "state").unwrap().1, long);
    assert_eq!(url.query_pairs().find(|(k, _)| k == "iss").unwrap().1, ORIGIN);
}

#[tokio::test]
async fn only_one_authenticated_approval_mints_a_code_for_the_parked_client() {
    let (_app_dir, app, _) = core(Some(true));
    let world = World { app: app.clone(), _dir: None };
    let workspace = world.studio("MCP review").ws;
    let (status, registered) = send(
        &app,
        Method::POST,
        "/api/mcp/register",
        &[("content-type", "application/json")],
        &json!({ "client_name": "Test client", "redirect_uris": [REDIRECT] }).to_string(),
    )
    .await;
    assert_eq!(status, 201, "{registered}");
    let verifier = "v".repeat(43);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let request = replace_param("client_id", registered["client_id"].as_str().unwrap());
    let request = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(url::form_urlencoded::parse(request.as_bytes()).filter(|(key, _)| key != "code_challenge"))
        .append_pair("code_challenge", &challenge)
        .finish();
    let decision = json!({ "decision": "approve", "selection": { "workspaceId": workspace, "scope": "read" } });
    let (status, _) = hand_over(&app, &request).await;
    assert_eq!(status, 200);
    let expired = review_id(&app).await;
    app.mcp_handoff.requests.lock().await.waiting.as_mut().unwrap().lifetime.wall -= LIFE;
    assert_eq!(decide(&app, &expired, decision.clone()).await, refused(404, "gone", GONE));
    assert_eq!(records(&app, Table::McpGrants), 0);
    assert_eq!(records(&app, Table::McpCodes), 0);
    let (status, handed) = hand_over(&app, &request).await;
    assert_eq!(status, 200);
    let id = handed["id"].as_str().unwrap();
    let review = review_id(&app).await;
    let approve = |selection| json!({ "decision": "approve", "selection": selection });
    let auth = bearer(&app);
    let done = format!("{PATH}/{review}/done");
    assert_eq!(
        send(&app, Method::POST, &done, &[("content-type", "application/json")], &decision.to_string()).await.0,
        401
    );
    assert_eq!(send(&app, Method::POST, &done, &[("authorization", &auth)], &decision.to_string()).await.0, 415);
    assert_eq!(
        decide(
            &app,
            &review,
            approve(json!({ "workspaceId": workspace, "scope": "read", "redirectUri": "https://other.test" }))
        )
        .await
        .0,
        400
    );
    assert_eq!(
        decide(&app, &review, approve(json!({ "workspaceId": krnl_core::new_id(Table::Workspaces), "scope": "read" })))
            .await
            .0,
        400
    );
    assert_eq!(records(&app, Table::McpGrants), 0);
    assert_eq!(records(&app, Table::McpCodes), 0);
    // The review ends between polls, but the code has its own delivery window from issuance.
    app.mcp_handoff.requests.lock().await.waiting.as_mut().unwrap().lifetime.wall -= LIFE - Duration::from_secs(10);
    assert_eq!(poll(&app, id).await, waiting());
    let (first, second) = tokio::join!(decide(&app, &review, decision.clone()), decide(&app, &review, decision));
    let mut statuses = [first.0, second.0];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 409]);
    assert_eq!(records(&app, Table::McpGrants), 1);
    assert_eq!(records(&app, Table::McpCodes), 1);
    assert_eq!(collected(&app, &review).await, (200, json!({"state":"approved"})));
    app.mcp_handoff.requests.lock().await.completed[0].delivery.lifetime.wall -= Duration::from_secs(10);
    // The first response is dropped without reading it, as an interrupted fetch would drop it.
    let request = Request::builder()
        .uri(format!("{PATH}/poll"))
        .header("host", "127.0.0.1:12345")
        .header(POLL_HEADER, id)
        .body(Body::empty())
        .unwrap();
    let interrupted = crate::router(app.clone()).oneshot(request).await.unwrap();
    assert_eq!(interrupted.status(), StatusCode::OK);
    drop(interrupted);
    let received = poll(&app, id).await;
    assert_eq!(poll(&app, id).await, received);
    assert_eq!(collected(&app, &review).await, (200, json!({"state":"approved"})));
    assert_eq!(received.1["state"], "done");
    let (base, query) = received.1["to"].as_str().unwrap().split_once('?').unwrap();
    assert_eq!(base, REDIRECT);
    let params: Map<String, Value> =
        url::form_urlencoded::parse(query.as_bytes()).map(|(k, v)| (k.into_owned(), json!(v))).collect();
    assert!(is_secret(params["code"].as_str().unwrap(), "atlas_code_"));
    assert_eq!(params["state"], "the client's own");
    assert_eq!(params["iss"], ORIGIN);

    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "authorization_code")
        .append_pair("client_id", registered["client_id"].as_str().unwrap())
        .append_pair("code", params["code"].as_str().unwrap())
        .append_pair("code_verifier", &verifier)
        .append_pair("redirect_uri", REDIRECT)
        .append_pair("resource", &format!("{ORIGIN}/api/mcp"))
        .finish();
    let (status, token) =
        send(&app, Method::POST, "/api/mcp/token", &[("content-type", "application/x-www-form-urlencoded")], &form)
            .await;
    assert_eq!(status, 200);
    assert_eq!(token["scope"], "read");
    assert!(token["access_token"].is_string());
    assert_eq!(collected(&app, &review).await, (200, json!({"state":"connected"})));
    app.mcp_handoff.requests.lock().await.completed[0].delivery.lifetime.wall -= CODE_LIFE;
    assert_eq!(poll(&app, id).await, is_gone());
}

#[tokio::test]
async fn only_the_apps_own_window_sees_or_answers_the_request() {
    let (_app_dir, app, _) = core(Some(true));
    let id = handed_id(&app).await;
    let review = review_id(&app).await;
    let unauthenticated = refused(401, "unauthenticated", "Authenticate with this app's launch token.");
    let body = json!({ "decision": "deny" }).to_string();
    let done = format!("{PATH}/{review}/done");
    for headers in [vec![], vec![("authorization", "Bearer wrong")], vec![("cookie", "krnl_signed_in=1")]] {
        assert_eq!(send(&app, Method::GET, PATH, &headers, "").await, unauthenticated, "{headers:?}");
        assert_eq!(send(&app, Method::POST, &done, &headers, &body).await, unauthenticated, "{headers:?}");
        assert_eq!(send(&app, Method::GET, &done, &headers, "").await, unauthenticated, "{headers:?}");
    }
    let auth = bearer(&app);
    let foreign =
        [("authorization", auth.as_str()), ("origin", "http://another.test"), ("content-type", "application/json")];
    assert_eq!(send(&app, Method::GET, PATH, &foreign, "").await.0, 403);
    assert_eq!(send(&app, Method::POST, &done, &foreign, &body).await.0, 403);
    let person = [("authorization", auth.as_str()), (crate::PERSON, "someone"), ("content-type", "application/json")];
    assert!(matches!(send(&app, Method::GET, PATH, &person, "").await.0, 400 | 403));
    assert!(matches!(send(&app, Method::POST, &done, &person, &body).await.0, 400 | 403));
    assert_eq!(poll(&app, &id).await, waiting());
    assert_eq!(records(&app, Table::McpGrants), 0);
}

#[tokio::test]
async fn cross_origin_reads_and_navigations_cannot_read_a_reply() {
    let (_app_dir, app, _) = core(Some(true));
    let id = handed_id(&app).await;
    assert_eq!(deny(&app, &review_id(&app).await).await.0, 200);
    let url = format!("{PATH}/poll");
    for (name, value) in [
        ("origin", "http://another.test"),
        ("sec-fetch-site", "same-site"),
        ("sec-fetch-site", "cross-site"),
        ("sec-fetch-site", "none"),
    ] {
        assert_eq!(send(&app, Method::GET, &url, &[(name, value), (POLL_HEADER, &id)], "").await.0, 403);
    }
    let alias = [("host", "localhost:12345"), ("sec-fetch-site", "same-origin"), (POLL_HEADER, id.as_str())];
    assert_eq!(send(&app, Method::GET, &url, &alias, "").await.0, 403);
    assert_eq!(send(&app, Method::GET, &url, &[], "").await, is_gone());
    assert_eq!(send(&app, Method::GET, &url, &[(POLL_HEADER, &id), (POLL_HEADER, &id)], "").await, is_gone());
    assert_eq!(send(&app, Method::HEAD, &url, &[(POLL_HEADER, &id)], "").await.0, 405);
    assert_eq!(
        send(
            &app,
            Method::OPTIONS,
            &url,
            &[
                ("origin", "http://another.test"),
                ("access-control-request-method", "GET"),
                ("access-control-request-headers", POLL_HEADER)
            ],
            ""
        )
        .await
        .0,
        405
    );
    assert_eq!(
        send(&app, Method::GET, &url, &[("sec-fetch-site", "same-origin"), (POLL_HEADER, &id)], "").await.1["state"],
        "done"
    );
    assert_eq!(poll(&app, &id).await.1["state"], "done");
}

#[tokio::test]
async fn a_wrong_id_learns_nothing() {
    let (_app_dir, app, _) = core(Some(true));
    let id = handed_id(&app).await;
    let mut near = id.clone();
    near.replace_range(42.., if id.ends_with('A') { "B" } else { "A" });
    for wrong in [near.as_str(), &id[..42], "x", &format!("{id}x")] {
        assert_eq!(poll(&app, wrong).await, is_gone(), "{wrong}");
        assert_eq!(deny(&app, wrong).await, refused(404, "gone", GONE), "{wrong}");
    }
    assert_eq!(poll(&app, &id).await, waiting());
}

#[tokio::test]
async fn a_request_ends_after_ten_minutes() {
    let (_app_dir, app, _) = core(Some(true));
    async fn age(app: &App, by: Duration) {
        let mut slot = app.mcp_handoff.requests.lock().await;
        let pending = slot.waiting.as_mut().unwrap();
        pending.lifetime.wall -= by;
    }
    let id = handed_id(&app).await;
    age(&app, LIFE - Duration::from_secs(5)).await;
    assert_eq!(poll(&app, &id).await, waiting());
    age(&app, Duration::from_secs(5)).await;
    assert_eq!(poll(&app, &id).await, is_gone());
    assert_eq!(pending(&app).await, (200, Value::Null));
    // Run out before the person answered: the answer is refused, as is reading it later.
    let id = handed_id(&app).await;
    let review = review_id(&app).await;
    age(&app, LIFE).await;
    assert_eq!(deny(&app, &review).await, refused(404, "gone", GONE));
    assert_eq!(poll(&app, &id).await, is_gone());
    // A wall clock moved back counts as run out too.
    let id = handed_id(&app).await;
    app.mcp_handoff.requests.lock().await.waiting.as_mut().unwrap().lifetime.wall += Duration::from_secs(60);
    assert_eq!(poll(&app, &id).await, is_gone());
}

#[tokio::test]
async fn simultaneously_starting_requests_get_one_review_slot() {
    let (_app_dir, app, opened) = core(Some(true));
    let search = search();
    let (one, two) = tokio::join!(hand_over(&app, &search), hand_over(&app, &search));
    let (first, busy) = if one.0 == 200 { (one, two) } else { (two, one) };
    assert_eq!(busy.0, 409);
    assert_eq!(busy.1["error"]["code"], "busy");
    let first_id = first.1["id"].as_str().unwrap();
    assert_eq!(opened.lock().unwrap().len(), 1);
    assert_eq!(deny(&app, &review_id(&app).await).await.0, 200);
    // The first browser may have closed; the pending review slot is available immediately.
    let second = handed_id(&app).await;
    assert_ne!(first_id, second);
    assert_eq!(poll(&app, first_id).await.1["state"], "done");
    assert_eq!(poll(&app, &second).await, waiting());
}

#[tokio::test]
async fn monotonic_expiry_releases_the_slot_even_if_the_wall_clock_is_fresh() {
    let (_app_dir, app, _) = core(Some(true));
    let id = handed_id(&app).await;
    app.mcp_handoff.requests.lock().await.waiting.as_mut().unwrap().lifetime.started -= LIFE;
    assert_eq!(poll(&app, &id).await, is_gone());
    assert_ne!(handed_id(&app).await, id);
}

#[tokio::test]
async fn the_answer_cache_preserves_undelivered_answers_until_they_expire() {
    let (_app_dir, app, _) = core(Some(true));
    let mut ids = Vec::new();
    for _ in 0..MAX_COMPLETED {
        ids.push(handed_id(&app).await);
        assert_eq!(deny(&app, &review_id(&app).await).await.0, 200);
    }
    assert_eq!(hand_over(&app, &search()).await.0, 503);
    for id in &ids {
        assert_eq!(poll(&app, id).await.1["state"], "done");
    }
    app.mcp_handoff.requests.lock().await.completed[0].delivery.lifetime.started -= CODE_LIFE;
    assert_eq!(poll(&app, &ids[0]).await, is_gone());
    assert_eq!(poll(&app, &handed_id(&app).await).await, waiting());
    assert_eq!(poll(&app, &ids[1]).await.1["state"], "done");
}

#[tokio::test]
async fn discard_admits_a_registered_request_while_unknown_clients_keep_trying() {
    let (_app_dir, app, opened) = core(Some(true));
    let abandoned = handed_id(&app).await;
    let review = review_id(&app).await;
    let unknown = replace_param("client_id", &format!("atlas_client_{}", "b".repeat(43)));
    let discard = json!({"decision":"discard"});
    assert_eq!(
        send(
            &app,
            Method::POST,
            &format!("{PATH}/{review}/done"),
            &[("content-type", "application/json")],
            &discard.to_string()
        )
        .await
        .0,
        401,
    );
    let (next, ()) = tokio::join!(
        async {
            assert_eq!(decide(&app, &review, discard).await.0, 200);
            handed_id(&app).await
        },
        async {
            for _ in 0..8 {
                assert_eq!(hand_over(&app, &unknown).await, refused(400, "bad_request", INVALID));
            }
        }
    );
    assert_eq!(poll(&app, &abandoned).await, is_gone());
    assert_eq!(poll(&app, &next).await, waiting());
    assert_eq!(opened.lock().unwrap().len(), 2);
    assert_eq!(records(&app, Table::McpGrants), 0);
}

#[tokio::test]
async fn the_redirect_must_be_registered_at_start_and_each_delivery() {
    let (_app_dir, app, opened) = core(Some(true));
    let other = format!("{REDIRECT}?unregistered=yes");
    assert_eq!(hand_over(&app, &replace_param("redirect_uri", &other)).await, refused(400, "bad_request", INVALID));
    assert_eq!(pending(&app).await, (200, Value::Null));
    assert!(opened.lock().unwrap().is_empty());
    let id = handed_id(&app).await;
    assert_eq!(deny(&app, &review_id(&app).await).await.0, 200);
    assert_eq!(poll(&app, &id).await.1["state"], "done");
    patch_registration(&app, json!({"redirectUris":[other]}));
    assert_eq!(poll(&app, &id).await, is_gone());
    patch_registration(&app, json!({"redirectUris":[REDIRECT]}));
    assert_eq!(poll(&app, &id).await, is_gone());
}

#[tokio::test]
async fn a_registration_that_expires_during_review_gets_neither_answer() {
    let (_app_dir, app, _) = core(Some(true));
    let workspace = World { app: app.clone(), _dir: None }.studio("MCP review").ws;
    for decision in [
        json!({"decision":"deny"}),
        json!({"decision":"approve", "selection":{"workspaceId":workspace, "scope":"read"}}),
    ] {
        patch_registration(&app, json!({"createdAt":now_ms()}));
        let id = handed_id(&app).await;
        let review = review_id(&app).await;
        patch_registration(&app, json!({"createdAt":now_ms() - 25.0 * 60.0 * 60_000.0}));
        assert_eq!(decide(&app, &review, decision).await, refused(404, "gone", GONE));
        assert_eq!(poll(&app, &id).await, is_gone());
        assert_eq!(pending(&app).await, (200, Value::Null));
    }
    assert_eq!(records(&app, Table::McpGrants), 0);
    assert_eq!(records(&app, Table::McpCodes), 0);
}

#[tokio::test]
async fn a_request_expiring_inside_consent_rolls_back_the_code_and_grant() {
    let (_app_dir, app, _) = core(Some(true));
    let workspace = World { app: app.clone(), _dir: None }.studio("MCP review").ws;
    let id = handed_id(&app).await;
    let review = review_id(&app).await;
    let approve =
        serde_json::from_value(json!({"decision":"approve", "selection":{"workspaceId":workspace, "scope":"read"}}))
            .unwrap();
    let core = app.clone();
    let response = tokio::task::spawn_blocking(move || {
        let checks = std::cell::Cell::new(0);
        let response = finish(&core, &review, approve, |_| {
            checks.set(checks.get() + 1);
            checks.get() == 2
        });
        assert_eq!(checks.get(), 2);
        response
    })
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(poll(&app, &id).await, is_gone());
    assert_eq!(records(&app, Table::McpGrants), 0);
    assert_eq!(records(&app, Table::McpCodes), 0);
}

#[tokio::test(start_paused = true)]
async fn stalled_start_bodies_time_out_and_release_their_capacity() {
    let (_app_dir, app, opened) = core(Some(true));
    let mut stalled = Vec::new();
    for _ in 0..START_READS {
        let stream = stream::iter([Ok::<_, std::io::Error>("{\"search\":\"")]).chain(stream::pending());
        let req = Request::builder()
            .method(Method::POST)
            .uri(PATH)
            .header("host", "127.0.0.1:12345")
            .header("origin", ORIGIN)
            .header("content-type", "application/json")
            .body(Body::from_stream(stream))
            .unwrap();
        let mut request = Box::pin(crate::router(app.clone()).oneshot(req));
        assert!(futures_util::poll!(&mut request).is_pending());
        stalled.push(request);
    }
    assert_eq!(hand_over(&app, &search()).await.0, 503);
    tokio::time::advance(BODY_TIMEOUT).await;
    for request in stalled {
        assert_eq!(request.await.unwrap().status(), StatusCode::REQUEST_TIMEOUT);
    }
    assert!(opened.lock().unwrap().is_empty());
    assert_eq!(hand_over(&app, &search()).await.0, 200);
}
