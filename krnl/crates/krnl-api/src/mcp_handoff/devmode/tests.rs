//! Native-only routes: no hosted twin to compare against. Each case drives the real router, as the approval
//! popup in a browser and the app's window call it (hub/src/devmode/handoff.ts).

use super::*;
use crate::functions::agent_api::tests::World;
use crate::functions::keys::sha256;
use crate::Identity;
use axum::body::Body;
use axum::http::{header, Method};
use krnl_store::test_support::test_dir;
use krnl_store::Store;
use tower::ServiceExt;

const ORIGIN: &str = "http://127.0.0.1:12345";
const APP: &str = "http://localhost:5173";

type Opened = Arc<std::sync::Mutex<Vec<String>>>;

struct Fixture {
    w: World,
    project: String,
    site: String,
    opened: Opened,
}

/// The app's core with a workspace its person owns and one dev mode site at `APP`. `opener` is what the
/// shell's window does when asked to show a page: None for a core with no window.
fn core(opener: Option<bool>) -> Fixture {
    let dir = test_dir("krnl-devmode-handoff-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[9; 32]).unwrap();
    let identity =
        Identity { token_identifier: format!("local|{}", store.device()), name: "Native".into(), email: String::new() };
    let mut app = App::new(store, identity, None);
    app.port.set(12345).unwrap();
    app.set_mcp_origin(ORIGIN);
    let opened = Opened::default();
    if let Some(shows) = opener {
        let seen = opened.clone();
        app.install_window_opener(move |path| {
            seen.lock().unwrap().push(path);
            std::future::ready(shows)
        });
    }
    let w = World { app: Arc::new(app), _dir: Some(dir) };
    let studio = w.studio("Stories");
    let project = w.project(&studio, "Website");
    let site = w.ui("devmode:saveSite", json!({ "projectId": project, "name": "Stories", "origins": [APP] }));
    Fixture { site: site.as_str().unwrap().to_owned(), project, w, opened }
}

impl Fixture {
    fn app(&self) -> &Arc<App> {
        &self.w.app
    }

    async fn send(&self, method: Method, uri: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
        let mut req = axum::http::Request::builder().method(method).uri(uri).header("host", "127.0.0.1:12345");
        for (key, value) in headers {
            req = req.header(*key, *value);
        }
        let res =
            crate::router(self.app().clone()).oneshot(req.body(Body::from(body.to_owned())).unwrap()).await.unwrap();
        let status = res.status().as_u16();
        assert!(res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
        let bytes = axum::body::to_bytes(res.into_body(), 64 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// The approval popup in the browser: no token, its own origin, JSON.
    async fn hand_over(&self, site: &str, origin: &str) -> (u16, Value) {
        let body = json!({ "site": site, "origin": origin }).to_string();
        self.send(Method::POST, PATH, &[("origin", ORIGIN), ("content-type", "application/json")], &body).await
    }

    async fn handed_id(&self) -> String {
        let (status, body) = self.hand_over(&self.site, APP).await;
        assert_eq!(status, 200, "{body}");
        body["id"].as_str().unwrap().to_owned()
    }

    async fn poll(&self, id: &str) -> (u16, Value) {
        self.send(Method::GET, &format!("{PATH}/poll"), &[(POLL_HEADER, id)], "").await
    }

    fn bearer(&self) -> String {
        format!("Bearer {}", self.app().token)
    }

    async fn pending(&self) -> (u16, Value) {
        self.send(Method::GET, PATH, &[("authorization", &self.bearer())], "").await
    }

    async fn review_id(&self) -> String {
        let (status, body) = self.pending().await;
        assert_eq!(status, 200, "{body}");
        body["review"].as_str().unwrap().to_owned()
    }

    async fn decide(&self, review: &str, decision: &str) -> (u16, Value) {
        let auth = self.bearer();
        let headers = [("authorization", auth.as_str()), ("content-type", "application/json")];
        let body = json!({ "decision": decision }).to_string();
        self.send(Method::POST, &format!("{PATH}/{review}/done"), &headers, &body).await
    }

    /// The browser connections the core holds that match `eq`.
    fn connections(&self, eq: &[(&str, Value)]) -> u64 {
        self.app().store.read(|r| r.count(Table::SiteConnections, eq)).unwrap()
    }
}

#[tokio::test]
async fn an_approval_in_the_window_reaches_the_browser_once_as_a_working_token() {
    let f = core(Some(true));
    let id = f.handed_id().await;
    let review = f.review_id().await;
    // The window is sent the review ID in a fragment, never the browser's capability.
    assert_eq!(*f.opened.lock().unwrap(), vec![format!("/connect/devmode#review-devmode={review}")]);
    assert_ne!(id, review);
    assert_eq!(f.pending().await.1, json!({ "review": review, "site": f.site, "origin": APP }));
    assert_eq!(f.poll(&id).await, (200, json!({ "state": "waiting" })));

    assert_eq!(f.decide(&review, "approve").await, (200, json!({ "ok": true })));
    let (status, body) = f.poll(&id).await;
    assert_eq!((status, &body["state"]), (200, &json!("done")));
    let token = body["token"].as_str().unwrap();
    assert!(token.starts_with("krnl_dev_"));
    assert_eq!(f.connections(&[("tokenHash", json!(sha256(token)))]), 1);
    // A lost reply loses nothing: the same capability reads the same answer until its window ends.
    assert_eq!(f.poll(&id).await, (status, body.clone()));
    // The window has nothing left to show, and cannot answer twice.
    assert_eq!(f.pending().await, (200, Value::Null));
    assert_eq!(f.decide(&review, "approve").await.1["error"]["code"], json!("answered"));
    assert_eq!(f.connections(&[("siteId", json!(f.site))]), 1);
}

#[tokio::test]
async fn a_request_that_ends_while_it_is_approved_leaves_no_connection_behind() {
    let f = core(Some(true));
    let id = f.handed_id().await;
    let review = f.review_id().await;
    let app = f.app().clone();
    let reply = tokio::task::spawn_blocking(move || finish(&app, &review, Done::Approve {}, |_| true)).await.unwrap();
    assert_eq!(reply.status(), StatusCode::NOT_FOUND);
    // The transaction rolled back: no token was made for a browser that has stopped asking.
    assert_eq!(f.connections(&[("siteId", json!(f.site))]), 0);
    assert_eq!(f.pending().await, (200, Value::Null));
    assert_eq!(f.poll(&id).await.0, 404);
}

#[tokio::test]
async fn cancelling_in_the_window_tells_the_browser_and_makes_no_token() {
    let f = core(Some(true));
    let id = f.handed_id().await;
    let review = f.review_id().await;
    assert_eq!(f.decide(&review, "deny").await, (200, json!({ "ok": true })));
    assert_eq!(f.decide(&review, "approve").await.1["error"]["code"], json!("answered"));
    assert_eq!(f.poll(&id).await, (200, json!({ "state": "denied" })));
    assert_eq!(f.connections(&[("siteId", json!(f.site))]), 0);
}

#[tokio::test]
async fn only_this_core_s_own_page_can_start_a_request() {
    let f = core(Some(true));
    let body = json!({ "site": f.site, "origin": APP }).to_string();
    // No Origin, another site's, or not JSON.
    assert_eq!(f.send(Method::POST, PATH, &[("content-type", "application/json")], &body).await.0, 403);
    let elsewhere = [("origin", APP), ("content-type", "application/json")];
    assert_eq!(f.send(Method::POST, PATH, &elsewhere, &body).await.0, 403);
    assert_eq!(f.send(Method::POST, PATH, &[("origin", ORIGIN), ("content-type", "text/plain")], &body).await.0, 415);
    assert!(f.opened.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_request_for_no_such_site_or_address_is_refused_before_the_window_opens() {
    let f = core(Some(true));
    for (site, origin) in [
        (f.site.as_str(), "http://localhost:9999"),
        (f.site.as_str(), "http://localhost:5173/"),
        ("not-a-site", APP),
        ("", APP),
    ] {
        let (status, body) = f.hand_over(site, origin).await;
        assert_eq!(status, 400, "{site} {origin}: {body}");
    }
    let extra = json!({ "site": f.site, "origin": APP, "token": "x" }).to_string();
    let headers = [("origin", ORIGIN), ("content-type", "application/json")];
    assert_eq!(f.send(Method::POST, PATH, &headers, &extra).await.0, 400);
    assert!(f.opened.lock().unwrap().is_empty());
    assert_eq!(f.pending().await, (200, Value::Null));
}

#[tokio::test]
async fn a_core_with_no_window_says_so_and_keeps_nothing() {
    let f = core(None);
    let (status, body) = f.hand_over(&f.site, APP).await;
    assert_eq!((status, body["error"]["code"].as_str()), (503, Some("no_window")));
    assert_eq!(f.pending().await, (200, Value::Null));

    // A window that cannot be shown is another answer: the app is there, and the popup says so.
    let f = core(Some(false));
    let (status, body) = f.hand_over(&f.site, APP).await;
    assert_eq!((status, body["error"]["code"].as_str()), (503, Some("unavailable")));
    // The slot was cleared, so the next request is opened rather than refused as busy.
    assert_eq!(f.pending().await, (200, Value::Null));
    assert_eq!(f.hand_over(&f.site, APP).await.0, 503);
    assert_eq!(f.opened.lock().unwrap().len(), 2);
}

/// The page and the frame ask in advance how Connect is approved here (F22): a core for one person with no window
/// cannot be connected from a browser until the app is open; one with a window approves there.
#[tokio::test]
async fn the_public_config_says_whether_a_window_can_approve_connect() {
    async fn config(f: &Fixture) -> Value {
        let (status, body) = f.send(Method::GET, "/api/config", &[], "").await;
        assert_eq!(status, 200, "{body}");
        body["devmodeHandoff"].clone()
    }
    assert_eq!(config(&core(None)).await, "app");
    assert_eq!(config(&core(Some(true))).await, "window");
    // A window that fails to show is still the app's: its popup says so when asked.
    assert_eq!(config(&core(Some(false))).await, "window");
}

#[tokio::test]
async fn one_request_waits_at_a_time() {
    let f = core(Some(true));
    f.handed_id().await;
    let (status, body) = f.hand_over(&f.site, APP).await;
    assert_eq!((status, body["error"]["code"].as_str()), (409, Some("busy")));
}

#[tokio::test]
async fn only_the_app_s_window_reads_or_answers_the_request() {
    let f = core(Some(true));
    f.handed_id().await;
    let review = f.review_id().await;
    assert_eq!(f.send(Method::GET, PATH, &[], "").await.0, 401);
    let json = [("content-type", "application/json")];
    let approve = json!({ "decision": "approve" }).to_string();
    assert_eq!(f.send(Method::POST, &format!("{PATH}/{review}/done"), &json, &approve).await.0, 401);
    // Another person's call through the app, as for OS authentication.
    let auth = f.bearer();
    let as_other =
        [("authorization", auth.as_str()), ("content-type", "application/json"), ("x-krnl-person", "someone")];
    // Refused before the core answers as anyone (400), or by the hand-off itself (403), as for MCP.
    assert!(matches!(f.send(Method::POST, &format!("{PATH}/{review}/done"), &as_other, &approve).await.0, 400 | 403));
    assert_eq!(f.connections(&[("siteId", json!(f.site))]), 0);
    // A review ID that is not this request's.
    assert_eq!(f.decide("someone-else", "approve").await.0, 404);
    // Nothing more than the decision.
    let auth = f.bearer();
    let headers = [("authorization", auth.as_str()), ("content-type", "application/json")];
    let more = json!({ "decision": "approve", "site": "other" }).to_string();
    assert_eq!(f.send(Method::POST, &format!("{PATH}/{review}/done"), &headers, &more).await.0, 400);
    assert!(f.pending().await.1.is_object());
}

#[tokio::test]
async fn a_poll_without_this_request_s_capability_learns_nothing() {
    let f = core(Some(true));
    let id = f.handed_id().await;
    let review = f.review_id().await;
    for wrong in [review.as_str(), "x", &id[..id.len() - 1]] {
        assert_eq!(f.poll(wrong).await, (404, json!({ "state": "gone" })));
    }
    let twice = [(POLL_HEADER, id.as_str()), (POLL_HEADER, id.as_str())];
    assert_eq!(f.send(Method::GET, &format!("{PATH}/poll"), &twice, "").await.0, 404);
    assert_eq!(
        f.send(Method::GET, &format!("{PATH}/poll"), &[(POLL_HEADER, id.as_str()), ("origin", APP)], "").await.0,
        403
    );
}

#[tokio::test]
async fn a_refused_approval_keeps_the_request_so_the_window_can_say_why() {
    let f = core(Some(true));
    let id = f.handed_id().await;
    let review = f.review_id().await;
    // The site lost the address while the request waited.
    f.w.ui(
        "devmode:saveSite",
        json!({ "projectId": f.project, "siteId": f.site, "name": "Stories", "origins": ["http://localhost:4000"] }),
    );
    let (status, body) = f.decide(&review, "approve").await;
    assert_eq!((status, body["error"]["code"].as_str()), (400, Some("not_found")));
    assert_eq!(f.poll(&id).await, (200, json!({ "state": "waiting" })));
    assert_eq!(f.decide(&review, "deny").await.0, 200);
    assert_eq!(f.poll(&id).await, (200, json!({ "state": "denied" })));
}
