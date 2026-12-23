use super::*;
use crate::functions::database_form_limits::{held, FORM_DAILY, FORM_IP, FORM_TOTAL, FORM_TRAPPED};
use crate::functions::form_turnstile::{verdict_of, Failure};
use crate::functions::{fields, world::World};
use crate::router;
use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::http::HeaderMap;
use axum::http::Request;
use axum::Router;
use krnl_core::Table;
use krnl_store::test_support::test_dir;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use tower::ServiceExt;

/// What Siteverify answers a fixture, given the secret and the proof.
type Provider = Arc<dyn Fn(&str, &str) -> Result<(u16, Vec<u8>), Failure> + Send + Sync>;

struct Fixture {
    w: World,
    db: String,
    form: String,
    token: String,
    /// The form routes with Turnstile's keys set and Siteverify answered by a provider, once `configure`d.
    turnstile: Option<Router>,
}

fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    w.app.port.set(46831).unwrap();
    let db = w.ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"name":"Private pipeline","properties":[
        {"id":"title","name":"Private name","type":"title"},
        {"id":"email","name":"Private email","type":"email"},
        {"id":"status","name":"Status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"}]}}
    ]})).as_str().unwrap().to_owned();
    let form = w
        .ok(
            &w.owner,
            "databaseForms:save",
            json!({"databaseId":db,"name":"Contact us","fields":[
        {"propertyId":"title","label":"Your name","help":"Tell us your name","required":true},
        {"propertyId":"email","label":"Email address","help":"","required":true}
    ],"defaults":{"status":"new"},"thankYou":"We will be in touch."}),
        )
        .as_str()
        .unwrap()
        .to_owned();
    w.ok(&w.owner, "databaseForms:publish", json!({"databaseId":db,"formId":form,"enabled":true}));
    let token = w.ok(&w.owner, "databaseForms:list", json!({"databaseId":db}))[0]["token"].as_str().unwrap().to_owned();
    Fixture { w, db, form, token, turnstile: None }
}

impl Fixture {
    fn ui(&self, path: &str, more: Value) -> Value {
        let mut more = fields(more);
        more.insert("databaseId".into(), json!(self.db));
        self.w.ok(&self.w.owner, path, Value::Object(more))
    }
    fn count(&self) -> i64 {
        self.ui("databases:get", json!({}))["database"]["rowCount"].as_i64().unwrap()
    }
    fn rows(&self) -> Vec<Value> {
        self.ui("databases:view", json!({"request":{}}))["rows"].as_array().unwrap().clone()
    }
    fn inbox(&self) -> Vec<Value> {
        self.w.ok(&self.w.owner, "inbox:list", json!({"workspaceId":self.w.ws})).as_array().unwrap().clone()
    }
    fn configure(&mut self, site: &str, secret: &str, provider: Provider) {
        let vars = [("TURNSTILE_SITE_KEY", site.to_owned()), ("TURNSTILE_SECRET_KEY", secret.to_owned())];
        let env = move |name: &str| vars.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
        let check = move |secret: String, proof: String| {
            let provider = provider.clone();
            async move { verdict_of(provider(&secret, &proof)) }
        };
        self.turnstile = Some(routes(env, check).with_state(self.w.app.clone()));
    }
    async fn request(
        &self,
        method: &str,
        path: &str,
        kind: &str,
        body: Body,
        ip: &str,
        extra: &[(&str, &str)],
    ) -> (u16, HeaderMap, String) {
        let routes = self.turnstile.clone().unwrap_or_else(|| router(self.w.app.clone()));
        send(routes, method, path, kind, body, ip, extra).await
    }
    async fn post(&self, values: Value, ip: &str) -> (u16, HeaderMap, String) {
        self.request(
            "POST",
            &format!("/api/forms/{}", self.token),
            "application/json",
            Body::from(values.to_string()),
            ip,
            &[],
        )
        .await
    }
    async fn get(&self, path: &str, ip: &str) -> (u16, HeaderMap, String) {
        self.request("GET", path, "", Body::empty(), ip, &[]).await
    }
    fn bucket(
        &self,
        l: &super::super::database_form_limits::Limit,
        key: &str,
    ) -> Option<super::super::database_form_limits::Held> {
        self.w.app.store.read(|r| held(r, l, key)).unwrap()
    }
}

async fn send(
    routes: Router,
    method: &str,
    path: &str,
    kind: &str,
    body: Body,
    ip: &str,
    extra: &[(&str, &str)],
) -> (u16, HeaderMap, String) {
    let mut builder =
        Request::builder().method(method).uri(path).header("host", "127.0.0.1:46831").header("content-type", kind);
    for (key, value) in extra {
        builder = builder.header(*key, *value);
    }
    let mut request = builder.body(body).unwrap();
    if !ip.is_empty() {
        request.extensions_mut().insert(ConnectInfo(format!("{ip}:51432").parse::<SocketAddr>().unwrap()));
    }
    let response = routes.oneshot(request).await.unwrap();
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let body = String::from_utf8(to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec()).unwrap();
    (status, headers, body)
}
fn good(title: &str) -> Value {
    json!({"title":title,"email":"ok@example.com"})
}
// TS: hub/server/handler.ts:78 json and :482, the answer when no route matches.
fn assert_no_route((status, headers, body): (u16, HeaderMap, String)) {
    assert_eq!(status, 404);
    assert_eq!(headers["content-type"], "application/json");
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(body, r#"{"error":"not_found"}"#);
}
fn assert_html_headers(h: &HeaderMap, check: bool) {
    assert_eq!(h["content-type"], "text/html; charset=utf-8");
    assert_eq!(h["cache-control"], "no-store");
    assert_eq!(h["referrer-policy"], "no-referrer");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert_eq!(h["strict-transport-security"], "max-age=31536000; includeSubDomains");
    assert_eq!(h["permissions-policy"],"accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()");
    let allowed = if check {
        "script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; "
    } else {
        ""
    };
    assert_eq!(h["content-security-policy"],format!("default-src 'none'; {allowed}style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"));
}

// TS: hub/convex/databaseForms.test.ts:54,425,648,673. Actual router, no launch credentials or person identity.
#[tokio::test]
async fn public_page_saves_attributed_rows_and_announces_committed_writes() {
    let f = fixture("form-http-saved");
    let template = f.ui("databaseTemplates:save", json!({"name":"Inbound","values":{"title":"Preset title"}}));
    f.ui("databaseTemplates:configure", json!({"defaultId":template}));
    f.ui("databaseForms:watch", json!({"watching":true}));
    let mut changes = f.w.app.hub.subscribe();
    let (status, headers, html) = f.get(&format!("/api/forms/{}", f.token), "192.0.2.1").await;
    assert_eq!(status, 200);
    assert_html_headers(&headers, false);
    for shown in
        ["Your name", "aria-describedby", "<title>Contact us · KRNL OS</title>", "<div class=\"brand\">KRNL OS</div>"]
    {
        assert!(html.contains(shown), "{shown}");
    }
    for hidden in ["Private pipeline", "Private name", "Status", &f.db, "turnstile", "cloudflare"] {
        assert!(!html.contains(hidden), "{hidden}");
    }
    assert!(changes.try_recv().is_err(), "private page turn announced a domain write");
    let mut values = good("Acme");
    values["memberId"] = json!(f.w.me);
    values["identity"] = json!({"tokenIdentifier":f.w.owner.token_identifier});
    let authorization = format!("Bearer {}", f.w.app.token);
    let (status, headers, thanks) = f
        .request(
            "POST",
            &format!("/api/forms/{}", f.token),
            "application/json",
            Body::from(values.to_string()),
            "192.0.2.1",
            &[("authorization", &authorization), ("turnstile-site-key", "forged"), ("turnstile-secret-key", "forged")],
        )
        .await;
    assert_eq!(status, 200);
    assert_html_headers(&headers, false);
    assert!(thanks.contains("We will be in touch."));
    assert_eq!(f.count(), 1);
    let row = &f.rows()[0];
    assert_eq!(row["values"], json!({"title":"Acme","email":"ok@example.com","status":"new"}));
    let actor =
        f.w.app.store.read(|r| Ok(r.get(Table::Members, row["createdBy"].as_str().unwrap())?.unwrap())).unwrap();
    assert_eq!(actor["name"], "Form: Contact us");
    let page = f.w.app.store.read(|r| Ok(r.get(Table::Docs, row["pageId"].as_str().unwrap())?.unwrap())).unwrap();
    assert_eq!(page["createdBy"], actor["_id"]);
    assert_eq!(page["updatedBy"], actor["_id"]);
    assert_eq!(f.inbox()[0]["n"]["title"], "New response to Contact us");
    assert_eq!(f.inbox()[0]["n"]["kind"], "form_response");
    let notice = changes.try_recv().expect("saved response was not announced");
    assert_eq!(notice.event, "changed");
}

// TS: hub/convex/databaseForms.test.ts:333,425; hub/server/handler.ts:247,261,482. Current publication and publisher
// access, raw last path component, trailing slashes dropped before routing.
#[tokio::test]
async fn current_links_raw_tokens_and_native_method_host_person_boundaries() {
    let f = fixture("form-http-boundaries");
    let path = format!("/api/forms/{}", f.token);
    assert_eq!(f.get(&format!("/api/forms/nested/{}?ignored=yes", f.token), "192.0.2.1").await.0, 200);
    assert_eq!(f.get(&format!("{path}/"), "192.0.2.1").await.0, 200);
    assert_eq!(f.get(&format!("{path}//"), "192.0.2.1").await.0, 200);
    for bad in [
        format!("/api/forms/%{}{}", &format!("{:02X}", f.token.as_bytes()[0]), &f.token[1..]),
        "/api/forms/nope".into(),
    ] {
        let (status, headers, body) = f.get(&bad, "192.0.2.1").await;
        assert_eq!(status, 404, "{bad}");
        assert_html_headers(&headers, false);
        assert!(body.contains("Form unavailable · KRNL OS"));
    }
    for bare in ["/api/forms", "/api/forms/", "/api/forms//"] {
        assert_no_route(f.get(bare, "192.0.2.1").await);
        assert_no_route(f.request("POST", bare, "application/json", Body::from("{}"), "192.0.2.1", &[]).await);
    }
    for method in ["PUT", "PATCH", "DELETE", "OPTIONS"] {
        assert_no_route(f.request(method, &path, "", Body::empty(), "192.0.2.1", &[]).await);
    }
    let (status, headers, body) = f.request("HEAD", &path, "", Body::empty(), "192.0.2.1", &[]).await;
    assert_eq!(status, 405);
    assert_eq!(headers["allow"], "GET, POST, PUT, DELETE, OPTIONS");
    assert_eq!(headers["cache-control"], "no-store");
    assert!(body.is_empty());
    let bad_host = Request::builder().uri(&path).header("host", "evil.example").body(Body::empty()).unwrap();
    assert_eq!(router(f.w.app.clone()).oneshot(bad_host).await.unwrap().status(), 403);
    #[cfg(not(feature = "test-identities"))]
    assert_eq!(f.request("GET", &path, "", Body::empty(), "192.0.2.1", &[("x-krnl-person", "rohan")]).await.0, 400);
    f.ui("databaseForms:publish", json!({"formId":f.form,"enabled":false}));
    assert_eq!(f.post(good("Disabled"), "192.0.2.1").await.0, 404);
    f.ui("databaseForms:publish", json!({"formId":f.form,"enabled":true,"regenerate":true}));
    assert_eq!(f.get(&path, "192.0.2.1").await.0, 404);
    let token = f.ui("databaseForms:list", json!({}))[0]["token"].as_str().unwrap().to_owned();
    f.w.patch(Table::Members, &f.w.me, json!({"removed":true}));
    assert_eq!(f.get(&format!("/api/forms/{token}"), "192.0.2.1").await.0, 404);
    f.w.patch(Table::Members, &f.w.me, json!({"removed":false}));
    f.ui("databaseForms:remove", json!({"formId":f.form}));
    assert_eq!(f.get(&format!("/api/forms/{token}"), "192.0.2.1").await.0, 404);
    assert_eq!(f.count(), 0);
}

struct StreamProbe {
    polls: Arc<AtomicUsize>,
    dropped: Arc<AtomicUsize>,
    chunk: Option<Vec<u8>>,
}
impl futures_util::Stream for StreamProbe {
    type Item = Result<bytes::Bytes, std::io::Error>;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        _: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.polls.fetch_add(1, Ordering::SeqCst);
        std::task::Poll::Ready(self.chunk.take().map(|c| Ok(bytes::Bytes::from(c))))
    }
}
impl Drop for StreamProbe {
    fn drop(&mut self) {
        self.dropped.fetch_add(1, Ordering::SeqCst);
    }
}
fn probe(chunk: Vec<u8>) -> (Body, Arc<AtomicUsize>, Arc<AtomicUsize>) {
    let polls = Arc::new(AtomicUsize::new(0));
    let dropped = Arc::new(AtomicUsize::new(0));
    (
        Body::from_stream(StreamProbe { polls: polls.clone(), dropped: dropped.clone(), chunk: Some(chunk) }),
        polls,
        dropped,
    )
}

// TS: hub/convex/databaseForms.test.ts:115; server/handler.test.ts:248-315. Actual streamed bytes, not a Content-Length gate.
#[tokio::test]
async fn streaming_size_fatal_utf8_and_body_shapes_are_visible_errors() {
    let f = fixture("form-http-body");
    let path = format!("/api/forms/{}", f.token);
    let (body, polls, dropped) = probe(vec![b'x'; FORM_BODY_LIMIT + 1]);
    let (status, _, html) =
        f.request("POST", &path, "application/json", body, "192.0.2.1", &[("content-length", "0")]).await;
    assert_eq!(status, 413);
    assert!(html.contains("too long to submit"));
    assert_eq!(polls.load(Ordering::SeqCst), 1);
    assert_eq!(dropped.load(Ordering::SeqCst), 1);
    let (body, polls, dropped) = probe(vec![0xff]);
    assert_eq!(f.request("POST", "/api/forms/nope", "application/json", body, "192.0.2.1", &[]).await.0, 404);
    assert_eq!(polls.load(Ordering::SeqCst), 0);
    assert_eq!(dropped.load(Ordering::SeqCst), 1);
    for bytes in [
        b"[]".to_vec(),
        b"null".to_vec(),
        b"true".to_vec(),
        b"1".to_vec(),
        b"\"text\"".to_vec(),
        b"{bad".to_vec(),
        vec![0xff],
        vec![b'{', b'"', 0xc3, b'"', b'}'],
    ] {
        let (status, _, html) = f.request("POST", &path, "application/json", Body::from(bytes), "192.0.2.1", &[]).await;
        assert_eq!(status, 400);
        assert!(html.contains("could not read your submission"));
        assert!(!html.contains("We will be in touch."));
    }
    // TS: hub/convex/databaseFormHttp.ts:51 compares the header's first part exactly, after Headers has trimmed the
    // value's ends.
    for kind in ["text/plain", "Application/JSON", "application/json ;charset=utf-8", ""] {
        assert_eq!(f.request("POST", &path, kind, Body::from("{}"), "192.0.2.1", &[]).await.0, 400, "{kind:?}");
    }
    for kind in [" application/json ", "application/json\t"] {
        let (status, _, html) = f.request("POST", &path, kind, Body::from("{}"), "192.0.2.1", &[]).await;
        assert_eq!(status, 422, "{kind:?}");
        assert!(html.contains("Please answer this question."));
    }
    let mut large = good("Exactly at limit");
    large["ignored"] = json!("x".repeat(FORM_BODY_LIMIT - large.to_string().len() - 13));
    let mut encoded = large.to_string();
    if encoded.len() < FORM_BODY_LIMIT {
        encoded.push_str(&" ".repeat(FORM_BODY_LIMIT - encoded.len()));
    }
    assert_eq!(encoded.len(), FORM_BODY_LIMIT);
    assert_eq!(
        f.request("POST", &path, "application/json;charset=utf-8", Body::from(encoded), "192.0.2.1", &[]).await.0,
        200
    );
    assert_eq!(
        f.request("POST", &path, "application/json", Body::from(format!("\u{feff}{}", good("BOM"))), "192.0.2.1", &[])
            .await
            .0,
        200
    );
    let too_many: Map<String, Value> = (0..101).map(|i| (format!("q{i}"), json!("x"))).collect();
    assert_eq!(f.post(Value::Object(too_many), "192.0.2.1").await.0, 400);
    let broken = futures_util::stream::iter(vec![
        Ok(bytes::Bytes::from_static(b"{\"title\":")),
        Err(std::io::Error::other("synthetic unreadable stream")),
    ]);
    assert_eq!(f.request("POST", &path, "application/json", Body::from_stream(broken), "192.0.2.1", &[]).await.0, 400);
    assert_eq!(f.count(), 2);
}

// TS: hub/convex/databaseForms.test.ts:137,259; handler.test.ts:284. Repeated URL fields and prototype names are own keys.
#[tokio::test]
async fn retry_keeps_escaped_answers_current_options_and_all_widgets() {
    let f = fixture("form-http-widgets");
    let properties = json!([
        {"id":"title","name":"Private title","type":"title"},{"id":"email","name":"Private email","type":"email"},
        {"id":"phone","name":"Private phone","type":"phone"},{"id":"number","name":"Private budget","type":"number","settings":{"min":10,"max":100}},
        {"id":"status","name":"Private status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"}]}},
        {"id":"notes","name":"Private notes","type":"text"},{"id":"multiple","name":"Private interests","type":"multi_select","settings":{"options":[{"id":"live","name":"Live","color":"blue"}]}},
        {"id":"checkbox","name":"Private checkbox","type":"checkbox"},{"id":"date","name":"Private date","type":"date"},
        {"id":"url","name":"Private url","type":"url"},{"id":"select","name":"Private select","type":"select","settings":{"options":[{"id":"yes","name":"Yes","color":"blue"}]}}
    ]);
    f.ui("databases:properties", json!({"properties":properties}));
    f.ui("databaseForms:save",json!({"formId":f.form,"name":"<Contact>","fields":(["title","email","phone","number","status","notes","multiple","checkbox","date","url","select"].iter().map(|id|json!({"propertyId":id,"label":format!("Question <{id}>"),"help":if *id=="phone" {"Include your country code"} else {""},"required":*id=="email"})).collect::<Vec<_>>()),"defaults":{},"thankYou":"Thanks!","redirect":"https://example.com/thanks"}));
    let path = format!("/api/forms/{}", f.token);
    let page = f.get(&path, "192.0.2.1").await.2;
    for widget in [
        "<textarea",
        "type=\"number\"",
        "type=\"tel\"",
        "type=\"checkbox\"",
        "type=\"date\"",
        "type=\"url\"",
        "type=\"email\"",
        " multiple",
    ] {
        assert!(page.contains(widget), "{widget}");
    }
    assert!(page.contains("step=\"any\" min=\"10\" max=\"100\""));
    let mut answers = json!({"title":"A & B","email":"bad","phone":"call me","number":"101","status":"removed","notes":"</textarea><script>alert(1)</script>","multiple":["live","removed"],"checkbox":true});
    let (status, headers, html) = f.post(answers.clone(), "192.0.2.1").await;
    assert_eq!(status, 422);
    assert!(headers.get("location").is_none());
    assert_eq!(html.matches("aria-invalid=\"true\"").count(), 5);
    for shown in [
        "Please check the marked answers",
        "aria-describedby=\"f2-help f2-error\"",
        "id=\"f2-error\"",
        "A &amp; B",
        "value=\"call me\"",
        "type=\"text\" value=\"101\"",
        "value=\"removed\" selected disabled",
        "value=\"live\" selected",
        " checked",
        "&lt;/textarea&gt;&lt;script&gt;",
    ] {
        assert!(html.contains(shown), "{shown}");
    }
    for hidden in ["Private", &f.db, "<script>"] {
        assert!(!html.contains(hidden));
    }
    assert_eq!(f.count(), 0);
    let body="title=Kept&email=ok%40example.com&phone=bad&multiple=live&multiple=removed&__proto__=one&__proto__=two&constructor=own&toString=own&_atlas_contact=";
    let (status, _, html) =
        f.request("POST", &path, "application/x-www-form-urlencoded", Body::from(body), "192.0.2.2", &[]).await;
    assert_eq!(status, 422);
    assert!(html.contains("value=\"live\" selected"));
    let own = read_values(
        Request::builder().header("content-type", "application/x-www-form-urlencoded").body(Body::from(body)).unwrap(),
    )
    .await
    .ok()
    .unwrap();
    assert_eq!(own["__proto__"], json!(["one", "two"]));
    assert_eq!(own["constructor"], "own");
    assert_eq!(own["toString"], "own");
    // TS: hub/convex/databaseFormHttp.ts:53 `new URLSearchParams(text)` drops one leading "?", and only one.
    let leading = read_values(
        Request::builder()
            .header("content-type", "application/x-www-form-urlencoded")
            .body(Body::from("??title=Kept&email=ok"))
            .unwrap(),
    )
    .await
    .ok()
    .unwrap();
    assert_eq!(Value::Object(leading), json!({"?title":"Kept","email":"ok"}));
    answers["email"] = json!("ok@example.com");
    answers["phone"] = json!("+1 202 555 0123");
    answers["number"] = json!(100);
    answers["status"] = json!("new");
    answers["multiple"] = json!(["live"]);
    let (status, headers, body) = f.post(answers, "192.0.2.1").await;
    assert_eq!(status, 303);
    assert_eq!(headers["location"], "https://example.com/thanks");
    assert_eq!(headers["referrer-policy"], "no-referrer");
    assert_eq!(headers["cache-control"], "no-store");
    assert!(body.is_empty());
    assert_eq!(f.count(), 1);
    assert_eq!(f.rows()[0]["values"]["number"], 100);
    let missing = f.post(json!({"title":"Kept missing answer"}), "192.0.2.3").await;
    assert_eq!(missing.0, 422);
    assert!(missing.2.contains("Please answer this question."));
    assert!(missing.2.contains("Kept missing answer"));
}

// TS: hub/convex/databaseForms.test.ts:115,506,808. Trap success precedes proof and never spends real budgets.
#[tokio::test]
async fn trap_is_the_only_silent_success_and_has_its_own_budget() {
    let mut f = fixture("form-http-trap");
    let calls = Arc::new(AtomicUsize::new(0));
    let watched = calls.clone();
    f.configure(
        "site",
        "secret",
        Arc::new(move |_, _| {
            watched.fetch_add(1, Ordering::SeqCst);
            panic!("trap asked for proof")
        }),
    );
    for value in [json!("bot"), Value::Null, json!(false), json!([])] {
        let mut input = good("Bot");
        input["_atlas_contact"] = value;
        let (status, _, html) = f.post(input, "192.0.2.1").await;
        assert_eq!(status, 200);
        assert!(html.contains("We will be in touch."));
    }
    assert_eq!(f.count(), 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(f.bucket(&FORM_TRAPPED, &f.form).unwrap().value, 999_996.0);
    assert!(f.bucket(&FORM_IP, &caller_key(Some("192.0.2.1"))).is_none());
    assert!(f.bucket(&FORM_TOTAL, &f.form).is_none());
    assert!(f.bucket(&FORM_DAILY, &f.form).is_none());
    f.w.patch(Table::DatabaseForms, &f.form, json!({"redirect":"https://example.com/thanks"}));
    let (status, headers, _) = f.post(json!({"_atlas_contact":"bot"}), "192.0.2.1").await;
    assert_eq!(status, 303);
    assert_eq!(headers["location"], "https://example.com/thanks");
    assert_eq!(f.count(), 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

// TS: hub/convex/databaseForms.test.ts:291,523,569,586; databaseDataBugs.test.ts:407. Existing helper tests cover the full limiter matrix.
#[tokio::test]
async fn full_attempt_and_failed_save_keep_answers_and_rollback_daily_budget() {
    let f = fixture("form-http-limits");
    f.w.patch(Table::Databases, &f.db, json!({"rowCount":50_000}));
    let (status, _, html) = f.post(good("Kept & retry"), "192.0.2.1").await;
    assert_eq!(status, 503);
    assert!(html.contains("We could not save your response"));
    assert!(html.contains("value=\"Kept &amp; retry\""));
    assert!(!html.contains("We will be in touch."));
    assert!(f.bucket(&FORM_DAILY, &f.form).is_none());
    assert!(f.rows().is_empty());
    f.w.patch(Table::Databases, &f.db, json!({"rowCount":0}));
    f.w.patch(Table::DatabaseForms, &f.form, json!({"dailyLimit":1}));
    assert_eq!(f.post(good("Saved"), "192.0.2.1").await.0, 200);
    let (status, _, html) = f.post(good("Full & kept"), "192.0.2.2").await;
    assert_eq!(status, 429);
    assert!(html.contains("reached its limit for today"));
    assert!(html.contains("Full &amp; kept"));
    assert_eq!(f.count(), 1);
    f.w.app
        .store
        .write(|w| {
            assert!(limit(w, &FORM_IP, &caller_key(Some("192.0.2.3")), 10.0, now_ms() + 5_000.0)?.is_ok());
            Ok(())
        })
        .unwrap();
    for forged in ["198.51.100.1", "198.51.100.2"] {
        let (status, _, html) = f
            .request(
                "POST",
                &format!("/api/forms/{}", f.token),
                "application/json",
                Body::from(good("Kept on limit").to_string()),
                "192.0.2.3",
                &[("x-forwarded-for", forged), ("x-vercel-forwarded-for", forged)],
            )
            .await;
        assert_eq!(status, 429);
        assert!(html.contains("Too many submissions from your network"));
        assert!(html.contains("Kept on limit"));
    }
}

// TS: hub/convex/databaseForms.test.ts:827. A question and the check can have the same underlying name.
#[tokio::test]
async fn a_question_named_after_the_proof_field_is_saved_separately() {
    let mut f = fixture("form-http-answer-prefix");
    let database = f.ui("databases:get", json!({}));
    let mut properties = database["database"]["properties"].as_array().unwrap().clone();
    properties.push(json!({"id":TURNSTILE_FIELD,"name":"Notes","type":"text"}));
    f.ui("databases:properties", json!({"properties":properties}));
    let forms = f.ui("databaseForms:list", json!({}));
    let mut fields = forms[0]["fields"].as_array().unwrap().clone();
    fields.push(json!({"propertyId":TURNSTILE_FIELD,"label":"Notes","required":true,"help":""}));
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Contact us","fields":fields,"defaults":{},"thankYou":"Thanks"}),
    );
    let path = format!("/api/forms/{}", f.token);
    let (_, _, html) = f.get(&path, "192.0.2.1").await;
    assert!(html.contains("name=\"answer.cf-turnstile-response\""));
    assert!(html.contains("name=\"answer.title\""));
    let path = format!("{path}?answers=1");
    assert!(html.contains(&format!("action=\"{path}\"")));
    let kind = "application/x-www-form-urlencoded";
    let plain =
        Body::from("answer.title=Plain&answer.email=ok%40example.com&answer.cf-turnstile-response=Without+proof");
    assert_eq!(f.request("POST", &path, kind, plain, "192.0.2.1", &[]).await.0, 200);

    f.configure(
        "site",
        "secret",
        Arc::new(|_, proof| {
            assert_eq!(proof, "proof-1");
            Ok((200, br#"{"success":true}"#.to_vec()))
        }),
    );
    let checked = Body::from("answer.title=Checked&answer.email=ok%40example.com&answer.cf-turnstile-response=With+proof&cf-turnstile-response=proof-1");
    assert_eq!(f.request("POST", &path, kind, checked, "192.0.2.2", &[]).await.0, 200);
    let values: Vec<_> = f.rows().into_iter().map(|row| row["values"][TURNSTILE_FIELD].clone()).collect();
    assert_eq!(values, [json!("Without proof"), json!("With proof")]);
}

// TS: hub/convex/databaseForms.test.ts:912. A page opened before names were encoded.
#[tokio::test]
async fn a_legacy_form_preserves_an_answer_or_asks_the_person_to_reenter_it() {
    let mut f = fixture("form-http-legacy-collision");
    let database = f.ui("databases:get", json!({}));
    let mut properties = database["database"]["properties"].as_array().unwrap().clone();
    properties.push(json!({"id":TURNSTILE_FIELD,"name":"Notes","type":"text"}));
    f.ui("databases:properties", json!({"properties":properties}));
    let forms = f.ui("databaseForms:list", json!({}));
    let mut fields = forms[0]["fields"].as_array().unwrap().clone();
    fields.push(json!({"propertyId":TURNSTILE_FIELD,"label":"Notes","required":false,"help":""}));
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Contact us","fields":fields,"defaults":{},"thankYou":"Thanks"}),
    );
    let path = format!("/api/forms/{}", f.token);
    let kind = "application/x-www-form-urlencoded";
    let body = "title=Legacy&email=ok%40example.com&cf-turnstile-response=Kept+answer";
    assert_eq!(f.request("POST", &path, kind, Body::from(body), "192.0.2.1", &[]).await.0, 200);
    assert_eq!(f.rows()[0]["values"][TURNSTILE_FIELD], "Kept answer");

    f.configure("site", "secret", Arc::new(|_, _| panic!("the old submission must be rejected before checking proof")));
    let body = Body::from(format!("{body}&cf-turnstile-response=proof-1"));
    let (status, _, html) = f.request("POST", &path, kind, body, "192.0.2.2", &[]).await;
    assert_eq!(status, 400);
    assert!(html.contains("Re-enter the marked answer"));
    assert!(html.contains("value=\"Legacy\""));
    assert!(html.contains("name=\"answer.cf-turnstile-response\""));
    assert!(!html.contains("proof-1"));
    assert_eq!(f.rows().len(), 1);
}

// TS: hub/convex/databaseForms.test.ts:55
#[tokio::test]
async fn legacy_names_and_versioned_encoding_accept_submissions_at_the_old_byte_limit() {
    let f = fixture("form-encoding-limit");
    let properties = json!([
        {"id":"title","name":"Name","type":"title"},
        {"id":"one","name":"One","type":"text"},
        {"id":"two","name":"Two","type":"text"},
    ]);
    f.ui("databases:properties", json!({"properties":properties}));
    let fields: Vec<_> = ["title", "one", "two"]
        .into_iter()
        .map(|id| json!({"propertyId":id,"label":id,"required":true,"help":""}))
        .collect();
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Lengths","fields":fields,"defaults":{},"thankYou":"Thanks"}),
    );
    let path = format!("/api/forms/{}", f.token);
    let kind = "application/x-www-form-urlencoded";
    let text = "%E2%82%AC".repeat(14_000);
    let mut old = format!("title=Old&answer.title=Ignored&one={text}&two={text}&ignored=");
    let fill = "x".repeat(FORM_BODY_LIMIT - old.len());
    old.push_str(&fill);
    assert_eq!(old.len(), FORM_BODY_LIMIT);
    assert_eq!(f.request("POST", &path, kind, Body::from(old), "192.0.2.1", &[]).await.0, 200);
    let new = format!("answer.title=New&answer.one={text}&answer.two={text}&ignored={fill}{}", "x".repeat(30));
    assert!(new.len() > FORM_BODY_LIMIT);
    let action = format!("{path}?answers=1");
    assert_eq!(f.request("POST", &action, kind, Body::from(new), "192.0.2.2", &[]).await.0, 200);
    assert_eq!(
        f.rows().iter().map(|row| row["values"]["title"].clone()).collect::<Vec<_>>(),
        [json!("Old"), json!("New")]
    );
}

// TS: hub/convex/databaseForms.test.ts:688,725,758,772. Configured proofs here are fixtures, never live Cloudflare calls.
#[tokio::test]
async fn configured_proof_missing_pass_failed_and_unavailable_preserve_source_order() {
    let mut f = fixture("form-http-check");
    let calls = Arc::new(AtomicUsize::new(0));
    let watched = calls.clone();
    f.configure(
        " site-key-for-test ",
        " secret-for-test ",
        Arc::new(move |secret, proof| {
            watched.fetch_add(1, Ordering::SeqCst);
            assert_eq!(secret, "secret-for-test");
            Ok(match proof {
                "pass" => (200, br#"{"success":true}"#.to_vec()),
                "bad" => (200, br#"{"success":false,"error-codes":["invalid-input-response"]}"#.to_vec()),
                "secret" => (200, br#"{"success":false,"error-codes":["invalid-input-secret"]}"#.to_vec()),
                "internal" => (200, br#"{"success":false,"error-codes":["internal-error"]}"#.to_vec()),
                "gateway" => (502, b"secret-for-test proof must not be copied".to_vec()),
                "json" => (200, b"not json".to_vec()),
                "timeout" => return Err(Failure::Timeout),
                _ => return Err(Failure::Unreadable),
            })
        }),
    );
    let (status, headers, html) = f.get(&format!("/api/forms/{}", f.token), "192.0.2.1").await;
    assert_eq!(status, 200);
    assert_html_headers(&headers, true);
    assert!(html.contains("class=\"cf-turnstile\" data-sitekey=\"site-key-for-test\""));
    assert!(!html.contains("secret-for-test"));
    let (status, _, html) = f.post(good("No check"), "192.0.2.1").await;
    assert_eq!(status, 400);
    assert!(html.contains("Complete the check"));
    assert!(html.contains("value=\"No check\""));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(f.bucket(&FORM_IP, &caller_key(Some("192.0.2.1"))).is_none());
    for (proof, status, message) in [
        ("bad", 403, "The check did not pass"),
        ("secret", 503, "We could not run the check"),
        ("internal", 503, "We could not run the check"),
        ("gateway", 503, "We could not run the check"),
        ("json", 503, "We could not run the check"),
        ("timeout", 503, "We could not run the check"),
        ("unreachable", 503, "We could not run the check"),
    ] {
        let mut values = good("Kept <answer>");
        values[TURNSTILE_FIELD] = json!(proof);
        let (actual, headers, html) = f.post(values, "192.0.2.2").await;
        assert_eq!(actual, status, "{proof}");
        assert_html_headers(&headers, true);
        assert!(html.contains(message));
        assert!(html.contains("Kept &lt;answer&gt;"));
        assert!(!html.contains("secret-for-test"));
        assert_eq!(f.count(), 0);
    }
    let mut values = good("Checked");
    values[TURNSTILE_FIELD] = json!("pass");
    assert_eq!(f.post(values, "192.0.2.1").await.0, 200);
    assert_eq!(f.count(), 1);
    assert_eq!(calls.load(Ordering::SeqCst), 8);
    assert!(f.rows()[0]["values"].get(TURNSTILE_FIELD).is_none());
    f.w.app
        .store
        .write(|w| {
            assert!(limit(w, &FORM_IP, &caller_key(Some("192.0.2.3")), 10.0, now_ms() + 5_000.0)?.is_ok());
            Ok(())
        })
        .unwrap();
    let mut limited = good("Limit before verification");
    limited[TURNSTILE_FIELD] = json!("pass");
    assert_eq!(f.post(limited, "192.0.2.3").await.0, 429);
    assert_eq!(calls.load(Ordering::SeqCst), 8);
}

// TS: hub/convex/databaseForms.test.ts:808. Incomplete setup refuses even trap bodies, before reading them.
#[tokio::test]
async fn incomplete_settings_take_no_answers_or_body_bytes() {
    for (site, secret) in [("site", ""), ("", "secret")] {
        let mut f = fixture("form-http-half");
        f.configure(site, secret, Arc::new(|_, _| panic!("incomplete setup verified proof")));
        let path = format!("/api/forms/{}", f.token);
        for method in ["GET", "POST"] {
            let (body, polls, _) = probe(good("Unread").to_string().into_bytes());
            let (status, headers, html) = f.request(method, &path, "application/json", body, "192.0.2.1", &[]).await;
            assert_eq!(status, 503);
            assert_html_headers(&headers, false);
            assert!(html.contains("cannot take responses right now"));
            assert_eq!(polls.load(Ordering::SeqCst), 0);
        }
        assert_eq!(f.count(), 0);
    }
}

// TS: hub/convex/databaseForms.test.ts:307; databaseFormHttp.ts:134,163,173,207. Revocation after read, at body or proof, never redirects or saves.
#[tokio::test]
async fn late_revocation_at_body_and_after_fixture_proof_is_not_success() {
    let f = fixture("form-http-revoke-body");
    let app = f.w.app.clone();
    let form = f.form.clone();
    let chunk = futures_util::stream::once(async move {
        app.store.write(|w| w.patch(Table::DatabaseForms, &form, fields(json!({"enabled":false})))).unwrap();
        Ok::<_, std::io::Error>(bytes::Bytes::from(good("Late body").to_string()))
    });
    assert_eq!(
        f.request(
            "POST",
            &format!("/api/forms/{}", f.token),
            "application/json",
            Body::from_stream(chunk),
            "192.0.2.1",
            &[]
        )
        .await
        .0,
        404
    );
    assert_eq!(f.count(), 0);
    let mut f = fixture("form-http-revoke-check");
    f.ui("databaseForms:save",json!({"formId":f.form,"name":"Contact us","fields":[{"propertyId":"title","label":"Title","help":"","required":true}],"defaults":{},"thankYou":"Thanks","redirect":"https://example.com/thanks"}));
    let hook = Arc::new(std::sync::Mutex::new(None::<std::sync::Weak<App>>));
    let captured = hook.clone();
    let form = f.form.clone();
    f.configure(
        "site",
        "secret",
        Arc::new(move |_, _| {
            captured
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .upgrade()
                .unwrap()
                .store
                .write(|w| w.patch(Table::DatabaseForms, &form, fields(json!({"enabled":false}))))
                .unwrap();
            Ok((200, br#"{"success":true}"#.to_vec()))
        }),
    );
    *hook.lock().unwrap() = Some(Arc::downgrade(&f.w.app));
    let mut values = good("Late proof");
    values[TURNSTILE_FIELD] = json!("fixture-proof");
    let (status, headers, html) = f.post(values, "192.0.2.1").await;
    assert_eq!(status, 404);
    assert!(headers.get("location").is_none());
    assert!(!html.contains("role=\"status\""));
    assert_eq!(f.count(), 0);
    assert!(f.bucket(&FORM_DAILY, &f.form).is_none());
    assert!(f.bucket(&FORM_IP, &caller_key(Some("192.0.2.1"))).is_some());
}

// TS: hub/convex/publicLimits.ts:14, databaseFormHttp.ts:104. Limit before form lookup; only socket addresses count.
#[tokio::test]
async fn page_turn_is_private_address_scoped_and_precedes_lookup() {
    let f = fixture("form-http-page-limit");
    let ip = "192.0.2.1";
    let key = caller_key(Some(ip));
    let ops = || {
        f.w.app.store.read(|r| Ok(r.conn().query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))?)).unwrap()
    };
    let before = ops();
    assert_eq!(f.get(&format!("/api/forms/{}", f.token), ip).await.0, 200);
    assert_eq!(ops(), before);
    f.w.app
        .store
        .write(|w| {
            // Freeze this fixture's exhausted bucket slightly ahead of wall time so scheduler delays
            // cannot refill a token during the routing assertions.
            w.conn().execute(
                "update databaseFormLimits set value=0,ts=?1 where name='formPage' and key=?2",
                krnl_store::rusqlite::params![now_ms() + 5_000.0, key],
            )?;
            Ok(())
        })
        .unwrap();
    for path in [format!("/api/forms/{}", f.token), "/api/forms/nope".into()] {
        let (status, headers, html) = f
            .request(
                "GET",
                &path,
                "",
                Body::empty(),
                ip,
                &[("x-forwarded-for", "203.0.113.8"), ("x-vercel-forwarded-for", "203.0.113.9")],
            )
            .await;
        assert_eq!(status, 429);
        assert_html_headers(&headers, false);
        assert!(headers["retry-after"].to_str().unwrap().parse::<u32>().unwrap() >= 1);
        assert!(html.contains("Too many requests") && html.contains("Wait a minute"));
        assert!(!html.contains("Form unavailable"));
    }
    assert_eq!(f.get("/api/forms/nope", "192.0.2.2").await.0, 404);
    assert_eq!(f.post(good("Page budget does not charge POST"), ip).await.0, 200);
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update databaseFormLimits set ts=?1 where name='formPage' and key=?2",
                krnl_store::rusqlite::params![now_ms() - 2_000.0, key],
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(f.get("/api/forms/nope", ip).await.0, 404);
    // Unknown transports share ip:unknown, whatever any forwarded header claims.
    assert_eq!(f.get("/api/forms/nope", "").await.0, 404);
    assert_eq!(
        f.w.app
            .store
            .read(|r| Ok(r.conn().query_row(
                "select count(*) from databaseFormLimits where name='formPage' and key='ip:unknown'",
                [],
                |r| r.get::<_, i64>(0)
            )?))
            .unwrap(),
        1
    );
}

// TS: hub/convex/publicLimits.ts:13-14. formPage is kept with the other buckets, so closing and reopening the
// profile keeps an exhausted address exhausted.
#[tokio::test]
async fn page_limit_survives_closing_and_reopening_the_profile() {
    let dir = test_dir("krnl-form-page-reopen-");
    let open = || {
        let store = krnl_store::Store::open(&dir.path().join("profile.db"), &[62; 32]).unwrap();
        let nobody =
            crate::Identity { token_identifier: "fixture|nobody".into(), name: "Fixture".into(), email: String::new() };
        let app = Arc::new(App::new(store, nobody, None));
        app.port.set(46831).unwrap();
        app
    };
    let key = caller_key(Some("192.0.2.10"));
    let app = open();
    app.store
        .write(|w| {
            for _ in 0..60 {
                assert!(limit(w, &FORM_PAGE, &key, 1.0, now_ms() + 5_000.0)?.is_ok());
            }
            assert!(limit(w, &FORM_PAGE, &key, 1.0, now_ms() + 5_000.0)?.is_err());
            Ok(())
        })
        .unwrap();
    drop(app);
    let app = open();
    let (status, headers, _) =
        send(router(app.clone()), "GET", "/api/forms/nope", "", Body::empty(), "192.0.2.10", &[]).await;
    assert_eq!(status, 429);
    assert!(headers.contains_key("retry-after"));
    assert_eq!(send(router(app.clone()), "GET", "/api/forms/nope", "", Body::empty(), "192.0.2.11", &[]).await.0, 404);
    assert_eq!(
        app.store.read(|r| Ok(r.conn().query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))?)).unwrap(),
        0
    );
    drop(app);
}

// TS: hub/convex/databaseForms.test.ts:569; databaseFormHttp.ts:204-215. A save that fails keeps the answers,
// spends the attempt but not the day, and announces nothing.
#[tokio::test]
async fn a_write_failure_after_debit_rolls_back_domain_rows_not_the_attempt() {
    let f = fixture("form-http-transaction");
    f.ui("databaseForms:watch", json!({"watching":true}));
    f.w.app.store.write(|w| {
        w.conn().execute_batch("create temp trigger fixture_abort_form_page before insert on docs begin select raise(abort,'fixture form write failure'); end;")?;Ok(())
    }).unwrap();
    let mut changes = f.w.app.hub.subscribe();
    let (status, _, html) = f.post(good("Retained after write failure"), "192.0.2.1").await;
    assert_eq!(status, 503);
    assert!(html.contains("Retained after write failure"));
    assert_eq!(f.count(), 0);
    assert!(f.rows().is_empty());
    assert!(f.inbox().is_empty());
    assert!(f.bucket(&FORM_DAILY, &f.form).is_none());
    assert!(f.bucket(&FORM_IP, &caller_key(Some("192.0.2.1"))).is_some());
    assert!(changes.try_recv().is_err());
    f.w.app
        .store
        .write(|w| {
            w.conn().execute_batch("drop trigger fixture_abort_form_page;")?;
            Ok(())
        })
        .unwrap();
    assert_eq!(f.post(good("Retried and saved"), "192.0.2.1").await.0, 200);
    assert_eq!(f.count(), 1);
    assert!(changes.try_recv().is_ok());
}

#[cfg(unix)]
mod tunnel;

#[tokio::test]
async fn every_public_form_state_uses_the_shared_controls_under_its_own_policy() {
    let f = fixture("form-theme");
    let path = format!("/api/forms/{}", f.token);
    for (_, headers, html) in [
        f.get(&path, "192.0.2.1").await,
        f.get("/api/forms/missing", "192.0.2.1").await,
        f.post(json!({"email":"invalid"}), "192.0.2.1").await,
        f.post(good("Studio"), "192.0.2.1").await,
    ] {
        crate::theme::assert_sheet(&html, &headers);
    }
}
