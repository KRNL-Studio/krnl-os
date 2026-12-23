use super::*;
use crate::functions::database_form_limits::{DEVMODE_FILE, DEVMODE_PASS};
use crate::functions::{fields, world::World};
use axum::body::{to_bytes, Body};
use axum::http::{HeaderMap, Request as HttpRequest};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use bytes::Bytes;
use krnl_core::Table;
use krnl_store::{Doc, Store};
use p256::{
    ecdsa::{signature::Verifier, Signature, VerifyingKey},
    elliptic_curve::sec1::ToSec1Point,
    SecretKey,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use tower::ServiceExt;

const APP: &str = "https://app.example.com";
const LOCAL: &str = "http://localhost:5173";
const NOW: f64 = 1_900_000_000_000.0;

struct Fixture {
    w: World,
    site: String,
    token: String,
    member: String,
    project: String,
    /// ATLAS_DEVMODE_KEYS and ATLAS_PUBLIC_URL as the routes read them: neither is set until `configure`.
    env: Arc<Mutex<Vec<(&'static str, String)>>>,
    /// What the routes read as the time: NOW until a test moves it.
    clock: Arc<Mutex<f64>>,
}
impl Fixture {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        w.app.port.set(46831).unwrap();
        let project = w
            .ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"ResumeGuru"}))
            .as_str()
            .unwrap()
            .to_owned();
        let (priya, member) = w.join("priya");
        let site = w
            .ok(
                &w.owner,
                "devmode:saveSite",
                json!({"projectId":project,"name":"ResumeGuru app","origins":[APP,LOCAL]}),
            )
            .as_str()
            .unwrap()
            .to_owned();
        let token = w.ok(&priya, "devmode:connect", json!({"siteId":site,"origin":APP})).as_str().unwrap().to_owned();
        Self { w, site, token, member, project, env: Default::default(), clock: Arc::new(Mutex::new(NOW)) }
    }
    fn configure(&self, keys: Option<String>, url: Option<&str>) {
        let set = [("ATLAS_DEVMODE_KEYS", keys), ("ATLAS_PUBLIC_URL", url.map(str::to_owned))];
        *self.env.lock().unwrap() = set.into_iter().filter_map(|(name, value)| Some((name, value?))).collect();
    }
    /// The same core as a hosted one, whose callers remote_auth verifies: it makes no keys of its own.
    fn hosted(mut self) -> Self {
        let auth = crate::remote_auth::RemoteAuth::tokens(
            &json!([{"sha256":"00".repeat(32),"email":"host@example.com"}]).to_string(),
            None,
        )
        .unwrap();
        Arc::get_mut(&mut self.w.app).expect("nothing else holds the app").install_remote_auth(auth);
        assert_eq!(self.w.app.mode(), "hosted");
        self
    }
    fn at(&self, now: f64) {
        *self.clock.lock().unwrap() = now;
    }
    /// The dev mode routes on the fixture's environment and clock.
    fn routes(&self) -> Router {
        let (env, clock) = (self.env.clone(), self.clock.clone());
        super::routes(
            Arc::new(move |name: &str| {
                env.lock().unwrap().iter().find(|(key, _)| *key == name).map(|(_, v)| v.clone())
            }),
            Arc::new(move || *clock.lock().unwrap()),
        )
        .with_state(self.w.app.clone())
    }
    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Body,
        ip: &str,
        extra: &[(&str, &str)],
    ) -> (u16, HeaderMap, String) {
        send(self.routes(), method, path, body, ip, extra).await
    }
    fn patch(&self, table: Table, id: &str, value: Value) {
        self.w.patch(table, id, value);
    }
    fn row(&self, table: Table, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
    }
    fn connection(&self) -> Doc {
        self.w
            .app
            .store
            .read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!(sha256(&self.token)))]))
            .unwrap()
            .unwrap()
    }
    async fn get(&self, path: &str) -> (u16, HeaderMap, String) {
        self.request("GET", path, Body::empty(), "192.0.2.7", &[]).await
    }
    async fn frame(&self) -> (u16, HeaderMap, String) {
        self.get(&format!("/api/devmode/frame?site={}", self.site)).await
    }
    async fn call_as(&self, token: &str, origin: &str, action: &str, args: Value) -> (u16, HeaderMap, Value) {
        let body = json!({"origin":origin,"action":action,"args":args,"memberId":self.w.me,"identity":{"tokenIdentifier":self.w.owner.token_identifier}});
        let (status, headers, text) = self
            .request(
                "POST",
                "/api/devmode/call",
                Body::from(body.to_string()),
                "192.0.2.7",
                &[("authorization", &format!("Bearer {token}")), ("x-krnl-member", &self.w.me)],
            )
            .await;
        (status, headers, serde_json::from_str(&text).unwrap())
    }
    async fn call(&self, action: &str, args: Value) -> (u16, HeaderMap, Value) {
        self.call_as(&self.token, APP, action, args).await
    }
    async fn file(&self, over: Value) -> (u16, HeaderMap, Value) {
        let mut value = pin();
        value.as_object_mut().unwrap().extend(fields(over));
        self.call("file", value).await
    }
    fn access(&self, level: &str) {
        self.w.ok(&self.w.owner,"members:setAccess",json!({"memberId":self.member,"perms":{"chat":"edit","issues":level,"docs":"edit","boards":"edit","agents":"none"}}));
    }
    fn shot(&self, member: &str) -> String {
        self.w.put(Table::Storage,json!({"path":format!("fixture-{}",rand::random::<u64>()),"contentType":"image/png","size":42,"grant":{"target":self.site,"owner":member,"workspace":self.w.ws}}))
    }
    fn snapshot(&self) -> Value {
        self.w
            .app
            .store
            .read(|r| {
                let mut out = json!({"connection":self.connection(),"project":self.row(Table::Projects,&self.project)});
                for table in [
                    "issues",
                    "pins",
                    "issueMedia",
                    "issueActivity",
                    "issueDescriptions",
                    "number_blocks",
                    "notifications",
                    "ops",
                ] {
                    let rows = r
                        .conn()
                        .prepare(&format!("select * from {table} order by 1"))?
                        .query_map([], |row| {
                            (0..row.as_ref().column_count())
                                .map(|i| Ok(format!("{:?}", row.get_ref(i)?)))
                                .collect::<krnl_store::rusqlite::Result<Vec<_>>>()
                        })?
                        .collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
                    out[table] = json!(rows);
                }
                Ok(out)
            })
            .unwrap()
    }
}

async fn send(
    routes: Router,
    method: &str,
    path: &str,
    body: Body,
    ip: &str,
    extra: &[(&str, &str)],
) -> (u16, HeaderMap, String) {
    let mut builder = HttpRequest::builder().method(method).uri(path).header("host", "127.0.0.1:46831");
    for (k, v) in extra {
        builder = builder.header(*k, *v);
    }
    let mut request = builder.body(body).unwrap();
    if !ip.is_empty() {
        request.extensions_mut().insert(ConnectInfo(format!("{ip}:51432").parse::<SocketAddr>().unwrap()));
    }
    let response = routes.oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let text = String::from_utf8(to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap();
    (status, headers, text)
}
fn pin() -> Value {
    json!({"note":"Save does nothing\nClicked twice.","url":format!("{APP}/settings?token=fixture#access_token=fixture"),"target":{"tag":"BUTTON","name":"Save","css":["button"],"rect":{"x":1,"y":2,"w":80,"h":32},"point":{"x":0.4,"y":1.7}},"page":{"title":"Settings","viewport":{"w":1440,"h":900,"dpr":2},"scrollY":120,"userAgent":"test"},"evidence":{"console":[],"network":[],"steps":[]},"shots":[]})
}
fn refusal(result: &(u16, HeaderMap, Value), status: u16, code: &str, message: &str) {
    assert_eq!(result.0, status);
    assert_eq!(result.2, json!({"error":{"code":code,"message":message}}));
    assert_eq!(result.1["content-type"], "application/json");
}
// TS: hub/server/handler.ts:78 json and :482, the answer when no route matches.
fn no_route((status, headers, body): (u16, HeaderMap, String)) {
    assert_eq!(status, 404);
    assert_eq!(headers["content-type"], "application/json");
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(body, r#"{"error":"not_found"}"#);
}
fn protected(headers: &HeaderMap) {
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(headers["referrer-policy"], "no-referrer");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
    assert_eq!(headers["permissions-policy"],"accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()");
    assert!(!headers.contains_key("x-frame-options"));
}
fn key(kid: &str, scalar: u8) -> Value {
    let secret = SecretKey::from_slice(&[scalar; 32]).unwrap();
    let point = secret.public_key().to_sec1_point(false);
    json!({"kty":"EC","crv":"P-256","kid":kid,"d":URL_SAFE_NO_PAD.encode(secret.to_bytes()),"x":URL_SAFE_NO_PAD.encode(point.x().unwrap()),"y":URL_SAFE_NO_PAD.encode(point.y().unwrap())})
}
fn verify(token: &str, jwks: &Value) -> Option<(Value, Value)> {
    let parts: Vec<_> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).ok()?).ok()?;
    let public = jwks["keys"].as_array()?.iter().find(|k| k["kid"] == header["kid"])?;
    let mut point = vec![4];
    point.extend(URL_SAFE_NO_PAD.decode(public["x"].as_str()?).ok()?);
    point.extend(URL_SAFE_NO_PAD.decode(public["y"].as_str()?).ok()?);
    let verifier = VerifyingKey::from_sec1_bytes(&point).ok()?;
    let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(parts[2]).ok()?).ok()?;
    verifier.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature).ok()?;
    let claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).ok()?).ok()?;
    Some((header, claims))
}

// TS: hub/convex/devmode.test.ts:196-232,287-302. HTTP controls; origin validation/connection budgets remain in helper tests.
#[tokio::test]
async fn frame_uses_current_origins_escapes_data_and_denies_missing_or_archived_sites() {
    let f = Fixture::new("dev-http-frame");
    let mut notices = f.w.app.hub.subscribe();
    f.patch(Table::Sites, &f.site, json!({"name":"</script><script>bad()</script>"}));
    let (status, h, html) = f.frame().await;
    assert_eq!(status, 200);
    protected(&h);
    assert_eq!(h["content-type"], "text/html; charset=utf-8");
    assert_eq!(h["content-security-policy"],format!("default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors {APP} {LOCAL}"));
    assert!(html.contains("\\u003c/script>\\u003cscript>bad()\\u003c/script>"));
    assert!(!html.contains("<script>bad()"));
    assert!(html.contains("<script src=\"/devmode-frame.js\"></script>"));
    assert!(notices.try_recv().is_err());
    f.patch(Table::Sites, &f.site, json!({"origins":[APP]}));
    assert!(!f.frame().await.1["content-security-policy"].to_str().unwrap().contains(LOCAL));
    for path in
        ["/api/devmode/frame".to_owned(), "/api/devmode/frame?site=nonsense".into(), "/api/devmode/frame?site=".into()]
    {
        let (status, h, text) = f.get(&path).await;
        assert_eq!(status, 404);
        protected(&h);
        assert_eq!(h["content-type"], "text/html; charset=utf-8");
        assert_eq!(h["content-security-policy"], "default-src 'none'; frame-ancestors 'none'");
        assert_eq!(text, "Dev mode is not set up for this site.");
    }
    f.patch(Table::Sites, &f.site, json!({"archived":true}));
    assert_eq!(f.frame().await.0, 404);
    refusal(&f.call("hello", json!({})).await, 401, "unauthorized", "Connect dev mode again");
}

// TS: hub/convex/publicLimits.test.ts:8-51. The fixture clock holds still, as the TS stubs Date.now.
#[tokio::test]
async fn frame_budget_precedes_lookup_ignores_forwarded_headers_and_is_independent_of_forms() {
    let f = Fixture::new("dev-http-limit");
    let mut notices = f.w.app.hub.subscribe();
    for _ in 0..60 {
        assert_eq!(f.get("/api/devmode/frame?site=nope").await.0, 404);
    }
    let (status, h, text) = f.frame().await;
    assert_eq!(status, 429);
    protected(&h);
    assert_eq!(h["retry-after"], "1");
    assert_eq!(h["content-type"], "text/plain; charset=utf-8");
    assert_eq!(h["content-security-policy"], "default-src 'none'; frame-ancestors 'none'");
    assert_eq!(text, "Too many requests. Wait a minute and try again.");
    for spoof in ["x-forwarded-for", "x-real-ip", "forwarded", "x-vercel-forwarded-for"] {
        assert_eq!(
            f.request("GET", "/api/devmode/frame", Body::empty(), "192.0.2.7", &[(spoof, "203.0.113.8")]).await.0,
            429
        );
    }
    assert_eq!(f.request("GET", "/api/devmode/frame", Body::empty(), "192.0.2.8", &[]).await.0, 404);
    let app = || crate::router(f.w.app.clone());
    assert_eq!(send(app(), "GET", "/api/forms/not-a-form", Body::empty(), "192.0.2.7", &[]).await.0, 404);
    assert_eq!(
        send(
            app(),
            "POST",
            "/api/forms/not-a-form",
            Body::from("{}"),
            "192.0.2.7",
            &[("content-type", "application/json")]
        )
        .await
        .0,
        404
    );
    let bucket =
        f.w.app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select value from databaseFormLimits where name='devmodeFrame' and key=?1",
                    [caller_key(Some("192.0.2.7"))],
                    |row| row.get::<_, f64>(0),
                )?)
            })
            .unwrap();
    assert_eq!(bucket, 0.0);
    assert!(notices.try_recv().is_err());
    // Every missing ConnectInfo request shares the unknown bucket, regardless of forwarded headers.
    for _ in 0..60 {
        assert_eq!(f.request("GET", "/api/devmode/frame", Body::empty(), "", &[]).await.0, 404);
    }
    assert_eq!(
        f.request("GET", "/api/devmode/frame", Body::empty(), "", &[("x-forwarded-for", "192.0.2.99")]).await.0,
        429
    );
}

// TS: hub/convex/publicLimits.ts:13-15. devmodeFrame is kept with the other buckets, so closing and reopening
// the profile keeps an address's spent turns, and one comes back each second after.
#[tokio::test]
async fn frame_budget_survives_closing_and_reopening_the_profile_then_refills_after_one_second() {
    let mut f = Fixture::new("dev-http-restart");
    for _ in 0..60 {
        assert_eq!(f.get("/api/devmode/frame").await.0, 404);
    }
    let path = f.w.app.store.path().to_owned();
    drop(f.w.app);
    let app = App::new(Store::open(&path, &[6; 32]).unwrap(), nobody(), None);
    app.port.set(46831).unwrap();
    f.w.app = Arc::new(app);
    let spoofed = [("x-forwarded-for", "198.51.100.22")];
    assert_eq!(f.request("GET", "/api/devmode/frame?site=nope", Body::empty(), "192.0.2.7", &spoofed).await.0, 429);
    assert_eq!(f.request("GET", "/api/devmode/frame?site=nope", Body::empty(), "192.0.2.8", &[]).await.0, 404);
    f.at(NOW + 999.0);
    assert_eq!(f.get("/api/devmode/frame").await.0, 429);
    f.at(NOW + 1000.0);
    assert_eq!(f.get("/api/devmode/frame").await.0, 404);
    assert_eq!(f.get("/api/devmode/frame").await.0, 429);
}

// TS: hub/convex/http.ts:332-342. The bearer is checked before the body is read, then the body as JSON, then its
// shape.
#[tokio::test]
async fn bearer_is_checked_before_body_and_json_shape_gates_precede_dispatch() {
    let f = Fixture::new("dev-http-body");
    let count = Arc::new(AtomicUsize::new(0));
    for auth in [
        "",
        "Basic krnl_dev_fixture",
        "Bearer atlas_fixture",
        "Bearer krnl_dev_",
        "Bearer krnl_dev_a b",
        "Bearerkrnl_dev_a",
    ] {
        let count = count.clone();
        let seen = count.clone();
        let body = Body::from_stream(futures_util::stream::once(async move {
            seen.fetch_add(1, Ordering::SeqCst);
            Err::<Bytes, std::io::Error>(std::io::Error::other("body must stay unread"))
        }));
        let (status, _, text) =
            f.request("POST", "/api/devmode/call", body, "192.0.2.7", &[("authorization", auth)]).await;
        assert_eq!(status, 401);
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({"error":{"code":"unauthorized","message":"Connect dev mode first"}})
        );
        assert_eq!(count.load(Ordering::SeqCst), 0);
    }
    let uppercase = f
        .request(
            "POST",
            "/api/devmode/call",
            Body::from("{"),
            "192.0.2.7",
            &[("authorization", "BEARER KRNL_DEV_fixture")],
        )
        .await;
    assert_eq!(uppercase.0, 400, "the source regex folds the token prefix too");
    assert_eq!(serde_json::from_str::<Value>(&uppercase.2).unwrap()["error"]["message"], "Body must be JSON");
    let auth = format!("bEaReR\t{}", f.token);
    for (body, message) in [
        ("{", "Body must be JSON"),
        ("null", "Send { origin, action, args }"),
        ("[]", "Send { origin, action, args }"),
        ("17", "Send { origin, action, args }"),
        (r#"{"origin":1,"action":"hello"}"#, "Send { origin, action, args }"),
        (r#"{"origin":"https://app.example.com","action":null}"#, "Send { origin, action, args }"),
    ] {
        let (status, _, text) = f
            .request("POST", "/api/devmode/call", Body::from(body.to_owned()), "192.0.2.7", &[("authorization", &auth)])
            .await;
        assert_eq!(status, 400);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["error"]["message"], message);
    }
    for args in [None, Some(Value::Null), Some(json!(false)), Some(json!([]))] {
        let mut body = json!({"origin":APP,"action":"pins"});
        if let Some(args) = args {
            body["args"] = args;
        }
        let (status, _, text) = f
            .request(
                "POST",
                "/api/devmode/call",
                Body::from(format!("\u{feff}{}", body)),
                "192.0.2.7",
                &[("authorization", &auth)],
            )
            .await;
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"result":[]}));
    }
    assert!(!f.connection().contains_key("lastUsedAt"), "reads were dispatched as mutations");
    refusal(&f.call("launch", json!({})).await, 400, "bad_request", "Unknown action");
    assert!(f.connection().contains_key("lastUsedAt"), "unknown writes must commit their source heartbeat");
}

// TS: hub/convex/devmode.test.ts:82,196-262. Actual read/write dispatch and metadata-only screenshot fixture; agent and byte assertions stay in helper tests.
#[tokio::test]
async fn calls_use_the_token_member_and_commit_file_rows_and_announcements() {
    let f = Fixture::new("dev-http-file");
    let mut notices = f.w.app.hub.subscribe();
    let hello = f.call("hello", json!({})).await;
    assert_eq!(hello.0, 200);
    assert_eq!(hello.2["result"]["me"]["name"], "Priya");
    assert_eq!(hello.2["result"]["canFile"], true);
    assert!(notices.try_recv().is_err());
    let upload = f.call("upload", Value::Null).await;
    assert_eq!(upload.0, 200);
    assert!(upload.2["result"].as_str().unwrap().contains("/api/storage/upload"));
    assert!(notices.try_recv().is_ok());
    let shot = f.shot(&f.member);
    let filed = f.file(json!({"shots":[{"storageId":shot,"role":"page"}]})).await;
    assert_eq!(filed.0, 200);
    assert!(!filed.1.contains_key("cache-control"));
    assert!(!filed.1.contains_key("access-control-allow-origin"));
    let issue = f.row(Table::Issues, filed.2["result"]["issueId"].as_str().unwrap());
    assert_eq!(issue["creatorId"], f.member);
    assert_eq!(issue["title"], "Save does nothing");
    assert!(!issue["description"].as_str().unwrap().contains("token=fixture"));
    assert_eq!(
        filed.2["result"]["path"],
        format!("/w/{}/p/{}/issues/{}", f.w.ws, f.project, issue["_id"].as_str().unwrap())
    );
    let media =
        f.w.app.store.read(|r| r.first(Table::IssueMedia, &[("issueId", issue["_id"].clone())])).unwrap().unwrap();
    assert_eq!(media["storageId"], shot);
    assert_eq!(media["createdBy"], f.member);
    let notice = notices.try_recv().expect("committed file was not announced");
    assert_eq!(notice.event, "changed");
    let pins = f.call("pins", json!({"route":"/settings"})).await;
    assert_eq!(pins.0, 200);
    assert_eq!(pins.2["result"][0]["issueId"], issue["_id"]);
    assert_eq!(pins.2["result"][0]["by"], "Priya");
    assert_eq!(f.call("pins", json!({"route":"/other"})).await.2, json!({"result":[]}));
    refusal(&f.call_as(&f.token, LOCAL, "hello", json!({})).await, 401, "unauthorized", "Connect dev mode again");
    refusal(
        &f.call_as("krnl_dev_madeup", APP, "hello", json!({})).await,
        401,
        "unauthorized",
        "Connect dev mode again",
    );
    f.access("view");
    assert_eq!(f.call("hello", Value::Null).await.2["result"]["canFile"], false);
    for action in ["file", "upload", "launch"] {
        refusal(&f.call(action, pin()).await, 403, "forbidden", "You can see pins here but not add them");
    }
    f.patch(Table::Members, &f.member, json!({"removed":true}));
    refusal(&f.call("hello", json!({})).await, 401, "unauthorized", "Connect dev mode again");
}

// TS: hub/convex/devmode.test.ts:262. HTTP filtering only; the existing helper case covers the wider visibility algorithm.
#[tokio::test]
async fn pins_obey_current_issue_visibility_and_cancelled_status() {
    let f = Fixture::new("dev-http-pins");
    let filed = f.file(json!({})).await;
    let issue = filed.2["result"]["issueId"].as_str().unwrap();
    f.patch(Table::Issues, issue, json!({"status":"in_progress"}));
    assert_eq!(f.call("pins", json!({"route":"/settings"})).await.2["result"][0]["status"], "working");
    f.patch(Table::Issues, issue, json!({"status":"canceled"}));
    assert_eq!(f.call("pins", json!({"route":"/settings"})).await.2, json!({"result":[]}));
    f.patch(Table::Issues, issue, json!({"status":"todo"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":f.project,"name":"Private"}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    f.patch(Table::Issues, issue, json!({"folderId":folder}));
    assert_eq!(f.call("pins", json!({"route":"/settings"})).await.2, json!({"result":[]}));
}

// TS: hub/convex/devmode.test.ts:320-372. Reached HTTP refusals plus SQL failure rollback; remaining screenshot permutations are existing helper cases.
#[tokio::test]
async fn application_refusals_and_sql_failures_rollback_without_announcements_or_budget_loss() {
    let f = Fixture::new("dev-http-rollback");
    let other = f.shot(&f.w.me);
    let mut notices = f.w.app.hub.subscribe();
    let before = f.snapshot();
    for (over, code, message) in [
        (json!({"note":" "}), "bad_request", "Say what is wrong"),
        (json!({"url":"https://evil.example/settings"}), "bad_request", "The pin is not on this site"),
        (
            json!({"shots":[{"storageId":other,"role":"page"}]}),
            "forbidden",
            "That screenshot was not uploaded for this site",
        ),
        (
            json!({"shots":[{"storageId":"nonsense","role":"page"}]}),
            "bad_request",
            "No such screenshot. Upload it again.",
        ),
    ] {
        refusal(&f.file(over).await, if code == "forbidden" { 403 } else { 400 }, code, message);
        assert_eq!(f.snapshot(), before);
        assert!(notices.try_recv().is_err());
    }
    refusal(
        &f.call("file", Value::Null).await,
        400,
        "bad_request",
        "Send { note, url, target, page, evidence, shots }",
    );
    assert_eq!(f.snapshot(), before);
    f.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger owned_pin_failure before insert on pins begin select raise(abort, 'owned failure must stay private'); end;")?)).unwrap();
    refusal(&f.file(json!({})).await, 500, "server_error", "Something went wrong on the server");
    assert_eq!(f.snapshot(), before);
    assert!(notices.try_recv().is_err());
    f.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger owned_pin_failure;")?)).unwrap();
    // The refusals and the SQL failure each rolled back their devmodeFile turn: all 30 are still there. They are
    // spent ahead of the clock, so no turn comes back before the next pin.
    let ahead = now_ms() + 5_000.0;
    f.w.app
        .store
        .write(|w| {
            for _ in 0..30 {
                assert!(limit(w, &DEVMODE_FILE, &f.member, 1.0, ahead)?.is_ok());
            }
            Ok(())
        })
        .unwrap();
    let limited = f.file(json!({})).await;
    refusal(&limited, 429, "rate_limited", "Too many pins in a minute. Wait a moment.");
    assert!(limited.1["retry-after"].to_str().unwrap().parse::<u64>().unwrap() > 0);
    assert!(
        f.connection().contains_key("lastUsedAt"),
        "rate refusal is a returned value and must commit its heartbeat"
    );
}

// TS: hub/convex/devmode.test.ts:287-302. Disconnect does not require the connection's old origin or current rights.
#[tokio::test]
async fn disconnect_is_idempotent_and_revokes_even_after_access_or_origin_changed() {
    let f = Fixture::new("dev-http-disconnect");
    f.patch(Table::Sites, &f.site, json!({"origins":[LOCAL]}));
    f.patch(Table::Members, &f.member, json!({"removed":true}));
    let r = f.call_as(&f.token, "https://different.example", "disconnect", Value::Null).await;
    assert_eq!(r.0, 200);
    assert_eq!(r.2, json!({"result":null}));
    assert!(f.connection().contains_key("revokedAt"));
    assert_eq!(f.call("disconnect", json!({})).await.0, 200);
    assert_eq!(f.call_as("krnl_dev_missing", APP, "disconnect", json!({})).await.0, 200);
    refusal(&f.call("hello", json!({})).await, 401, "unauthorized", "Connect dev mode again");
}

// TS: hub/tests/devmode-pass.test.ts:76,96,173,230. ES256 is checked here against the served key set; the
// package's own verifier checks these passes in krnl/tools/side-by-side/tests/devmodePass.test.mjs.
#[tokio::test]
async fn passes_have_exact_claims_unique_v4_jtis_and_rotation_uses_the_first_key() {
    let f = Fixture::new("dev-http-pass");
    let a = key("a-2026-10", 1);
    let b = key("b-2027-01", 2);
    let raw = json!({"keys":[a.clone()]}).to_string();
    assert!(pass::signs(Some(&raw)));
    f.configure(Some(raw), Some("https://os.krnl.test/path"));
    let served = f.get("/.well-known/devmode-jwks.json").await;
    assert_eq!(served.0, 200);
    assert_eq!(served.1["cache-control"], "public, max-age=300");
    assert_eq!(served.1["access-control-allow-origin"], "*");
    let jwks: Value = serde_json::from_str(&served.2).unwrap();
    assert_eq!(jwks["keys"][0].as_object().unwrap().len(), 7);
    assert!(jwks["keys"][0].get("d").is_none());
    assert!(!served.2.contains(a["d"].as_str().unwrap()));
    let mut jtis = std::collections::HashSet::new();
    let mut first = Value::Null;
    let uuid = regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").unwrap();
    for _ in 0..3 {
        let response =
            f.call("pass", json!({"member":f.w.me,"site":"forged","issuer":"https://forged.example","keys":[b]})).await;
        assert_eq!(response.0, 200);
        assert_eq!(response.1["cache-control"], "no-store");
        let result = response.2["result"].clone();
        let token = result["token"].as_str().unwrap();
        let (header, claims) = verify(token, &jwks).unwrap();
        assert_eq!(header, json!({"alg":"ES256","kid":"a-2026-10","typ":"JWT"}));
        assert_eq!(claims.as_object().unwrap().len(), 8);
        for (k, v) in [
            ("scope", json!("devmode")),
            ("site", json!(f.site)),
            ("iss", json!("https://os.krnl.test")),
            ("aud", json!(APP)),
            ("sub", json!(f.member)),
        ] {
            assert_eq!(claims[k], v);
        }
        assert_eq!(claims["iat"], json!((NOW / 1000.0).floor() as i64));
        assert_eq!(claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(), 300);
        assert_eq!(result["expiresAt"].as_i64().unwrap(), claims["exp"].as_i64().unwrap() * 1000);
        let jti = claims["jti"].as_str().unwrap();
        assert!(uuid.is_match(jti));
        assert!(jtis.insert(jti.to_owned()));
        if first.is_null() {
            first = result;
        }
    }
    f.configure(Some(json!([b.clone(), a.clone()]).to_string()), Some("https://os.krnl.test"));
    let next = f.call("pass", json!({})).await.2["result"].clone();
    let both: Value = serde_json::from_str(&f.get("/.well-known/devmode-jwks.json").await.2).unwrap();
    assert_eq!(verify(next["token"].as_str().unwrap(), &both).unwrap().0["kid"], "b-2027-01");
    assert!(verify(first["token"].as_str().unwrap(), &both).is_some());
    f.configure(Some(b.to_string()), Some("https://os.krnl.test"));
    let only_b: Value = serde_json::from_str(&f.get("/.well-known/devmode-jwks.json").await.2).unwrap();
    assert!(verify(first["token"].as_str().unwrap(), &only_b).is_none());
    assert!(verify(next["token"].as_str().unwrap(), &only_b).is_some());
    f.configure(Some(a.to_string()), None);
    let fallback = f.call("pass", json!({})).await;
    assert_eq!(
        verify(fallback.2["result"]["token"].as_str().unwrap(), &jwks).unwrap().1["iss"],
        "http://127.0.0.1:46831"
    );
}

// TS: hub/tests/devmode-pass.test.ts:122,129,159,173,189; convex/http.ts:346-356. Current authority and budget,
// committed lastUsedAt, then keys and issuer.
#[tokio::test]
async fn pass_refusals_precede_key_checks_and_committed_access_is_not_rolled_back_by_signing_failure() {
    let f = Fixture::new("dev-http-pass-order").hosted();
    let mut notices = f.w.app.hub.subscribe();
    assert_eq!(f.get("/.well-known/devmode-jwks.json").await.2, "{\"keys\":[]}");
    refusal(&f.call("pass", json!({})).await, 503, "not_configured", "This KRNL OS does not issue dev mode passes yet");
    assert!(f.connection().contains_key("lastUsedAt"));
    assert!(notices.try_recv().is_ok());
    f.configure(Some("not json - private fixture marker".into()), Some("not a URL"));
    refusal(
        &f.call_as("krnl_dev_missing", APP, "pass", json!({})).await,
        401,
        "unauthorized",
        "Connect dev mode again",
    );
    refusal(&f.call_as(&f.token, LOCAL, "pass", json!({})).await, 401, "unauthorized", "Connect dev mode again");
    f.access("view");
    refusal(&f.call("pass", json!({})).await, 403, "forbidden", "You can see pins here but not test as other accounts");
    f.access("edit");
    f.patch(Table::SiteConnections, f.connection()["_id"].as_str().unwrap(), json!({"lastUsedAt":1}));
    refusal(&f.call("pass", json!({})).await, 500, "server_error", "Something went wrong on the server");
    assert_ne!(f.connection()["lastUsedAt"], 1);
    let keys = f.get("/.well-known/devmode-jwks.json").await;
    assert_eq!(keys.0, 503);
    assert_eq!(keys.1["cache-control"], "no-store");
    assert!(!keys.1.contains_key("access-control-allow-origin"));
    assert_eq!(keys.2, "{\"error\":\"Dev mode keys are not set up correctly\"}");
    f.configure(Some(key("a", 1).to_string()), Some("not a URL"));
    refusal(&f.call("pass", json!({})).await, 500, "server_error", "Something went wrong on the server");
    // Spend the member's remaining turns ahead of the clock, so none comes back; unusable keys must not win.
    let ahead = now_ms() + 5_000.0;
    f.w.app
        .store
        .write(|w| {
            while limit(w, &DEVMODE_PASS, &f.member, 1.0, ahead)?.is_ok() {}
            Ok(())
        })
        .unwrap();
    let limited = f.call("pass", json!({})).await;
    refusal(&limited, 429, "rate_limited", "Too many passes in a minute. Wait a moment.");
    assert!(limited.1["retry-after"].to_str().unwrap().parse::<u64>().unwrap() > 0);
}

// A local core has nobody to set ATLAS_DEVMODE_KEYS: it makes its own set the first time it is needed, keeps it in
// its database, publishes only the public half, and signs every pass with it. The variable still wins when set.
#[tokio::test]
async fn a_local_core_makes_and_keeps_its_own_keys_when_none_are_configured() {
    let f = Fixture::new("dev-http-local-keys");
    let stored = || -> Option<String> {
        use krnl_store::rusqlite::OptionalExtension;
        f.w.app
            .store
            .read(|r| {
                Ok(r.conn()
                    .query_row("select value from meta where key = ?1", [pass::LOCAL_KEYS], |row| row.get(0))
                    .optional()?)
            })
            .unwrap()
    };
    assert_eq!(stored(), None);
    let process = pass::configured(std::env::var("ATLAS_DEVMODE_KEYS").ok());
    if process.is_none() {
        // Signing already says yes: the first pass makes the keys.
        assert_eq!(f.w.ok(&f.w.owner, "devmode:signing", json!({})), json!(true));
    }
    let served = f.get("/.well-known/devmode-jwks.json").await;
    assert_eq!(served.0, 200);
    assert_eq!(served.1["access-control-allow-origin"], "*");
    let jwks: Value = serde_json::from_str(&served.2).unwrap();
    let published = jwks["keys"].as_array().unwrap();
    assert_eq!(published.len(), 1);
    assert!(published[0].get("d").is_none());
    let kid = published[0]["kid"].as_str().unwrap().to_owned();
    assert!(kid.starts_with("local-"), "{kid}");
    let kept = stored().expect("the key set is kept in the database");
    let private: Value = serde_json::from_str(&kept).unwrap();
    assert!(!served.2.contains(private["keys"][0]["d"].as_str().unwrap()));
    assert!(pass::signs(Some(&kept)));
    if process.is_none() {
        assert_eq!(f.w.ok(&f.w.owner, "devmode:signing", json!({})), json!(true));
    }

    // Every pass is signed with that one key, for this core's own address, and the set never changes.
    for _ in 0..2 {
        let response = f.call("pass", json!({})).await;
        assert_eq!(response.0, 200, "{}", response.2);
        let (header, claims) = verify(response.2["result"]["token"].as_str().unwrap(), &jwks).unwrap();
        assert_eq!(header["kid"], json!(kid));
        assert_eq!(claims["iss"], "http://127.0.0.1:46831");
        assert_eq!(claims["aud"], APP);
    }
    assert_eq!(stored().as_deref(), Some(kept.as_str()));
    assert_eq!(pass::local_keys(&f.w.app.store).unwrap(), kept);
    assert_eq!(f.get("/.well-known/devmode-jwks.json").await.2, served.2);

    // ATLAS_DEVMODE_KEYS, once set, is the key set, here as on a server.
    f.configure(Some(key("configured", 3).to_string()), None);
    let configured: Value = serde_json::from_str(&f.get("/.well-known/devmode-jwks.json").await.2).unwrap();
    assert_eq!(configured["keys"][0]["kid"], "configured");
    let response = f.call("pass", json!({})).await;
    assert_eq!(verify(response.2["result"]["token"].as_str().unwrap(), &configured).unwrap().0["kid"], "configured");
}

// A kept set that no longer signs (damaged or edited by hand) does not leave the profile without passes for
// good: the next pass replaces it with a new one, which is then kept.
#[tokio::test]
async fn a_local_core_replaces_a_kept_key_set_that_no_longer_signs() {
    let f = Fixture::new("dev-http-local-keys-damaged");
    f.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute("insert into meta (key, value) values (?1, 'not a key set')", [pass::LOCAL_KEYS])?)
        })
        .unwrap();
    let response = f.call("pass", json!({})).await;
    assert_eq!(response.0, 200, "{}", response.2);
    let kept = pass::local_keys(&f.w.app.store).unwrap();
    assert_ne!(kept, "not a key set");
    assert!(pass::signs(Some(&kept)));
    let jwks: Value = serde_json::from_str(&f.get("/.well-known/devmode-jwks.json").await.2).unwrap();
    let (header, _) = verify(response.2["result"]["token"].as_str().unwrap(), &jwks).unwrap();
    assert!(header["kid"].as_str().unwrap().starts_with("local-"));
    assert_eq!(pass::local_keys(&f.w.app.store).unwrap(), kept);
}

// A hosted core never makes keys of its own: without ATLAS_DEVMODE_KEYS it issues no passes and says so.
#[tokio::test]
async fn a_hosted_core_without_configured_keys_makes_none() {
    let f = Fixture::new("dev-http-hosted-keys").hosted();
    assert_eq!(f.get("/.well-known/devmode-jwks.json").await.2, "{\"keys\":[]}");
    refusal(&f.call("pass", json!({})).await, 503, "not_configured", "This KRNL OS does not issue dev mode passes yet");
    if pass::configured(std::env::var("ATLAS_DEVMODE_KEYS").ok()).is_none() {
        assert_eq!(f.w.ok(&f.w.owner, "devmode:signing", json!({})), json!(false));
    }
    let made: i64 =
        f.w.app
            .store
            .read(|r| {
                Ok(r.conn().query_row("select count(*) from meta where key = 'devmode_keys'", [], |row| row.get(0))?)
            })
            .unwrap();
    assert_eq!(made, 0);
}

// TS: hub/tests/devmode-pass.test.ts:129. The pass path rechecks folder/origin/site/member state on every request.
#[tokio::test]
async fn passes_stop_when_current_site_folder_origin_member_or_connection_changes() {
    let f = Fixture::new("dev-http-pass-access");
    f.configure(Some(key("a", 1).to_string()), None);
    assert_eq!(f.call("pass", json!({})).await.0, 200);
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":f.project,"name":"Private"}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    for (table, id, patch, undo) in [
        (Table::Sites, f.site.clone(), json!({"folderId":folder}), json!({"folderId":null})),
        (Table::Sites, f.site.clone(), json!({"origins":[LOCAL]}), json!({"origins":[APP,LOCAL]})),
        (Table::Sites, f.site.clone(), json!({"archived":true}), json!({"archived":null})),
        (Table::Members, f.member.clone(), json!({"removed":true}), json!({"removed":null})),
        (
            Table::SiteConnections,
            f.connection()["_id"].as_str().unwrap().into(),
            json!({"expiresAt":1}),
            json!({"expiresAt":now_ms()+60000.0}),
        ),
    ] {
        f.patch(table, &id, patch);
        refusal(&f.call("pass", json!({})).await, 401, "unauthorized", "Connect dev mode again");
        f.patch(table, &id, undo);
        assert_eq!(f.call("pass", json!({})).await.0, 200);
    }
    f.call("disconnect", json!({})).await;
    refusal(&f.call("pass", json!({})).await, 401, "unauthorized", "Connect dev mode again");
}

// TS: hub/tests/devmode-pass.test.ts:189,213; existing parser tests cover first-point validation and container forms.
#[tokio::test]
async fn unusable_key_sets_never_publish_private_fields_and_signing_shares_the_same_configuration() {
    let f = Fixture::new("dev-http-bad-keys");
    let a = key("fixture-private-key-name", 1);
    let b = key("b", 2);
    for bad in [
        "not json".into(),
        json!({"keys":[]}).to_string(),
        json!({"keys":[{"kty":"oct","kid":"x","k":"private fixture"}]}).to_string(),
        json!({"keys":[{ "kty":"EC","crv":"P-256","x":a["x"],"y":a["y"],"kid":"x"}]}).to_string(),
        json!({"keys":[a.clone(),a.clone()]}).to_string(),
        json!({"keys":[{"kty":"EC","crv":"P-256","x":a["x"],"y":a["y"],"d":a["d"]}]}).to_string(),
    ] {
        assert!(!pass::signs(Some(&bad)));
        f.configure(Some(bad), None);
        let r = f.get("/.well-known/devmode-jwks.json").await;
        assert_eq!(r.0, 503);
        assert_eq!(r.1["cache-control"], "no-store");
        assert!(!r.2.contains(a["d"].as_str().unwrap()));
        refusal(&f.call("pass", json!({})).await, 500, "server_error", "Something went wrong on the server");
    }
    assert!(!pass::signs(None));
    assert!(!pass::signs(Some("")));
    assert!(pass::signs(Some(&b.to_string())));
    // The query reads the process's ATLAS_DEVMODE_KEYS, as the routes do. Without it this local core signs
    // with its own keys.
    let process = pass::configured(std::env::var("ATLAS_DEVMODE_KEYS").ok());
    assert_eq!(f.w.ok(&f.w.owner, "devmode:signing", json!({})), process.is_none_or(|raw| pass::signs(Some(&raw))));
    f.configure(Some(b.to_string()), None);
    let r = f.get("/.well-known/devmode-jwks.json").await;
    let public: Value = serde_json::from_str(&r.2).unwrap();
    assert_eq!(public["keys"][0]["kid"], "b");
    assert!(!r.2.contains(b["d"].as_str().unwrap()));
}

// TS: hub/server/handler.ts:247,261-263,468,482; the Host and person checks are this core's own. Every trailing
// slash is dropped before routing, HEAD never reaches a route, the body is read whole, and any other method or
// path is no route.
#[tokio::test]
async fn native_host_person_head_body_and_method_boundaries_remain_in_force() {
    let f = Fixture::new("dev-http-boundary");
    let app = || crate::router(f.w.app.clone());
    let req =
        HttpRequest::builder().uri("/api/devmode/frame").header("host", "evil.example").body(Body::empty()).unwrap();
    assert_eq!(app().oneshot(req).await.unwrap().status(), StatusCode::FORBIDDEN);
    for path in ["/api/devmode/frame", "/api/devmode/call", "/.well-known/devmode-jwks.json"] {
        let (status, headers, body) = send(app(), "HEAD", path, Body::empty(), "192.0.2.7", &[]).await;
        assert_eq!(status, 405, "{path}");
        assert_eq!(headers["allow"], "GET, POST, PUT, DELETE, OPTIONS");
        assert_eq!(headers["cache-control"], "no-store");
        assert!(body.is_empty());
        #[cfg(not(feature = "test-identities"))]
        assert_eq!(send(app(), "GET", path, Body::empty(), "192.0.2.7", &[("x-krnl-person", "priya")]).await.0, 400);
    }
    let oversized = vec![b'x'; 2 * 1024 * 1024 + 1];
    let unsigned = send(app(), "POST", "/api/devmode/call", Body::from(oversized.clone()), "192.0.2.7", &[]).await;
    assert_eq!(unsigned.0, 401);
    let bearer = format!("Bearer {}", f.token);
    let (status, _, text) =
        send(app(), "POST", "/api/devmode/call", Body::from(oversized), "192.0.2.7", &[("authorization", &bearer)])
            .await;
    assert_eq!(status, 400);
    assert_eq!(text, r#"{"error":{"code":"bad_request","message":"Body must be JSON"}}"#);
    for (method, path) in [
        ("POST", "/api/devmode/frame"),
        ("GET", "/api/devmode/call"),
        ("POST", "/.well-known/devmode-jwks.json"),
        ("GET", "/api/devmode"),
        ("GET", "/api/devmode/"),
        ("GET", "/api/devmode/frame/extra"),
        ("GET", "/.well-known/devmode-jwks.json/extra"),
    ] {
        no_route(send(app(), method, path, Body::empty(), "192.0.2.7", &[]).await);
    }
    assert_eq!(f.get("/.well-known/devmode-jwks.json/").await.0, 200);
    assert_eq!(f.get("/.well-known/devmode-jwks.json//").await.0, 200);
    assert_eq!(f.get(&format!("/api/devmode/frame/?site={}", f.site)).await.0, 200);
    let body = json!({"origin":APP,"action":"pins","args":{}}).to_string();
    let (status, _, text) =
        f.request("POST", "/api/devmode/call//", Body::from(body), "192.0.2.7", &[("authorization", &bearer)]).await;
    assert_eq!(status, 200);
    assert_eq!(text, r#"{"result":[]}"#);
}

#[tokio::test]
async fn the_connect_frame_and_browser_error_use_the_shared_controls() {
    let f = Fixture::new("frame-theme");
    let (_, headers, html) = f.frame().await;
    crate::theme::assert_sheet(&html, &headers);
    let (_, headers, html) =
        f.request("GET", "/api/devmode/frame", Body::empty(), "192.0.2.1", &[("accept", "text/html")]).await;
    crate::theme::assert_sheet(&html, &headers);
}
