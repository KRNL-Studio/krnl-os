//! Connecting the App and its webhook, through the routes: hub/convex/github.test.ts:279-287 and :484-528, and what
//! http.ts:215-281 answers on the paths those tests do not take, the desktop's answers with nothing configured among
//! them (D1). What a delivery does once taken is in github_ingest/tests.rs.

use std::sync::Arc;

use axum::body::Body;
use axum::http::Request as HttpRequest;
use hmac::{Hmac, Mac};
use krnl_core::Table;
use serde_json::{json, Value};
use sha2::Sha256;
use tower::ServiceExt;

use super::{router, SETUP_PATH, WEBHOOK_PATH};
use crate::functions::agent_api::tests::message;
use crate::functions::github::tests::{pr, ENV, G, INSTALLATION, PR};
use crate::functions::github_lib::read_state;
use crate::functions::now_ms;
use crate::outbound::{Failure, Response, Routes};
use crate::storage::encode_component;
use crate::App;

/// TS: github.test.ts:10 SECRET
pub(crate) const SECRET: &str = "webhook-secret";

/// What a route answered.
pub(crate) struct Answer {
    pub(crate) status: u16,
    pub(crate) location: Option<String>,
    pub(crate) content_type: Option<String>,
    pub(crate) body: String,
}

impl Answer {
    pub(crate) fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

/// One request to the routes, as `t.fetch` sends it.
pub(crate) fn fetch(app: &Arc<App>, req: HttpRequest<Body>) -> Answer {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let res = router().with_state(app.clone()).oneshot(req).await.unwrap();
        let header = |name: &str| res.headers().get(name).map(|v| v.to_str().unwrap().to_owned());
        let (status, location, content_type) = (res.status().as_u16(), header("location"), header("content-type"));
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        Answer { status, location, content_type, body: String::from_utf8(bytes.to_vec()).unwrap() }
    })
}

/// `JSON.stringify({ installation: { id: installation }, repository, ...payload })`, as the tests' `send` writes a
/// delivery (github.test.ts:81-82, releaseFeeds.test.ts:113-114).
pub(crate) fn delivery(installation: i64, repository: &Value, payload: &Value) -> String {
    let mut body = json!({ "installation": { "id": installation }, "repository": repository });
    body.as_object_mut().unwrap().extend(payload.as_object().unwrap().clone());
    body.to_string()
}

/// `sha256=` and the hex HMAC of `body` under `secret`. TS: github.test.ts:83-85
pub(crate) fn signature(secret: &str, body: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(body.as_bytes());
    format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
}

/// A delivery signed with `secret`, as GitHub posts one. TS: github.test.ts:86-95
pub(crate) fn webhook(app: &Arc<App>, event: &str, delivery: &str, secret: &str, body: &str) -> Answer {
    let req = HttpRequest::builder()
        .method("POST")
        .uri(WEBHOOK_PATH)
        .header("x-github-event", event)
        .header("x-github-delivery", delivery)
        .header("x-hub-signature-256", signature(secret, body))
        .body(Body::from(body.to_owned()))
        .unwrap();
    fetch(app, req)
}

fn get(app: &Arc<App>, uri: &str) -> Answer {
    fetch(app, HttpRequest::builder().method("GET").uri(uri).body(Body::empty()).unwrap())
}

/// GitHub sending the person back from installing. TS: github.test.ts:497-498 (setupAt)
fn setup_at(app: &Arc<App>, id: i64, state: &str) -> Answer {
    let cookie = cookie_for_state(app, state);
    setup_in_browser(app, id, state, &cookie)
}

fn cookie_for_state(app: &App, state: &str) -> String {
    let url = format!("https://github.com/setup?state={}", encode_component(state, false));
    super::setup_cookie(app, &url)
        .and_then(|header| header.to_str().ok()?.split(';').next().map(str::to_owned))
        .unwrap_or_default()
}

fn setup_in_browser(app: &Arc<App>, id: i64, state: &str, cookie: &str) -> Answer {
    let state = encode_component(state, false);
    fetch(
        app,
        HttpRequest::builder()
            .method("GET")
            .uri(format!("{SETUP_PATH}?installation_id={id}&setup_action=install&code=abc&state={state}"))
            .header("Cookie", cookie)
            .body(Body::empty())
            .unwrap(),
    )
}

/// An authenticated browser RPC sets the cookie in the same answer as the URL.
fn start_setup(g: &G, project: &str) -> (String, String) {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
        let req = HttpRequest::builder()
            .method("POST")
            .uri("/api/rpc")
            .header("Host", "127.0.0.1:0")
            .header("Authorization", format!("Bearer {}", g.w.app.token))
            .header("Content-Type", "application/json")
            .body(Body::from(
                json!({"calls":[
                    {"kind":"mutation","path":"github:connectUrl","args":{"projectId":project}}
                ]})
                .to_string(),
            ))
            .unwrap();
        let res = crate::router(g.w.app.clone()).oneshot(req).await.unwrap();
        let cookie = res.headers().get("set-cookie").map(|c| c.to_str().unwrap().to_owned());
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        let url = value["results"][0]["value"].as_str().unwrap_or_else(|| panic!("{value}")).to_owned();
        let cookie = cookie.expect("setup cookie");
        assert!(cookie.ends_with("Path=/api/github/setup; Max-Age=3600; HttpOnly; SameSite=Lax"));
        (url, cookie.split(';').next().unwrap().to_owned())
    })
}

/// The `state` of the address connectUrl gave.
fn state_of(url: &str) -> String {
    let url = url::Url::parse(url).unwrap();
    url.query_pairs().find(|(k, _)| k == "state").unwrap().1.into_owned()
}

/// GitHub's two answers the setup page asks for, as github.test.ts:499-504 fakes them: `installations` on every page.
fn github(g: &G, installations: Value) -> Arc<Routes> {
    g.w.app.outbound.route(
        Routes::new()
            .json("POST https://github.com/login/oauth/access_token", json!({ "access_token": "user-token" }))
            .json("GET https://api.github.com/user/installations", json!({ "installations": installations })),
    )
}

fn deliveries(g: &G) -> u64 {
    g.w.app.store.read(|r| r.count(Table::GithubDeliveries, &[])).unwrap()
}

// TS: hub/convex/github.test.ts:484-528
#[test]
fn connecting_only_an_admin_and_only_an_installation_github_says_is_theirs() {
    let g = G::new("github-connect");
    g.w.app.outbound.set_env(&ENV);
    let (url, cookie) = start_setup(&g, &g.project);
    assert!(url.starts_with("https://github.com/apps/atlas-krnl/installations/new?state="), "{url}");
    let state = state_of(&url);
    let read = read_state(SECRET, Some(state.as_str()), now_ms()).unwrap();
    assert_eq!((&read.w, &read.m, &read.p), (&g.s.ws, &g.s.owner, &g.project));

    let (priya, _) = g.priya();
    let refused = g.w.ui_as(&priya, "github:connectUrl", json!({ "projectId": g.project })).unwrap_err();
    assert!(message(refused).contains("owner or admin"));

    let calls = github(&g, json!([{ "id": INSTALLATION, "account": { "login": "krnl", "type": "Organization" } }]));
    assert_eq!(setup_in_browser(&g.w.app, INSTALLATION, &state, "").location.as_deref(), Some("/"));
    let (second, different_cookie) = start_setup(&g, &g.project);
    assert_ne!(url, second);
    assert_eq!(setup_in_browser(&g.w.app, INSTALLATION, &state, &different_cookie).location.as_deref(), Some("/"));
    assert!(calls.keys().is_empty());
    let back = |outcome: &str| format!("/w/{}/p/{}/changelog?github={outcome}", g.s.ws, g.project);
    // Someone else's installation: refused.
    let refused = setup_at(&g.w.app, 999, &state);
    assert_eq!(refused.location, Some(back("not-yours")));
    // A forged state: sent home.
    let forged = format!("x{}", &state[1..]);
    assert_eq!(setup_at(&g.w.app, INSTALLATION, &forged).location.as_deref(), Some("/"));
    let ok = setup_in_browser(&g.w.app, INSTALLATION, &state, &cookie);
    assert_eq!(ok.status, 302);
    assert_eq!(ok.location, Some(back("connected")));
    assert!(calls.keys().contains(&"POST https://github.com/login/oauth/access_token".to_owned()));
    assert_eq!(
        g.w.ui("github:forProject", json!({ "projectId": g.project }))["installations"],
        json!([{ "installationId": INSTALLATION, "account": "krnl", "accountType": "Organization", "suspended": false }])
    );
    // Priya cannot see installations, but can see which repositories are connected.
    let theirs = g.w.ui_as(&priya, "github:forProject", json!({ "projectId": g.project })).unwrap();
    assert_eq!((&theirs["canManage"], &theirs["installations"]), (&json!(false), &json!([])));

    // The same installation for another workspace is refused.
    let other = g.w.studio("Other");
    let other_project = g.w.project(&other, "Other");
    let other_url = g.w.ui("github:connectUrl", json!({ "projectId": other_project }));
    let taken = setup_at(&g.w.app, INSTALLATION, &state_of(other_url.as_str().unwrap()));
    assert_eq!(taken.location, Some(format!("/w/{}/p/{other_project}/changelog?github=taken", other.ws)));
}

#[test]
fn a_lost_setup_code_reply_is_recorded_and_same_callback_never_exchanges_again() {
    let g = G::new("github-setup-interrupted");
    g.w.app.outbound.set_env(&ENV);
    let (url, cookie) = start_setup(&g, &g.project);
    let state = state_of(&url);
    let provider = "POST https://github.com/login/oauth/access_token";
    let routes = g.w.app.outbound.route(Routes::new().on(provider, |_| Err(Failure::Timeout)));
    let outcome = |name| format!("/w/{}/p/{}/changelog?github={name}", g.s.ws, g.project);
    for _ in 0..2 {
        let reply = setup_in_browser(&g.w.app, INSTALLATION, &state, &cookie);
        assert_eq!(reply.location, Some(outcome("interrupted")));
    }
    assert_eq!(routes.keys(), [provider]);
    let view = || g.w.ui("github:forProject", json!({ "projectId": g.project }));
    assert_eq!(view()["connectionInterrupted"], true);
    assert_eq!(view()["installations"], json!([]));
    let (fresh, fresh_cookie) = start_setup(&g, &g.project);
    let good = github(&g, json!([{ "id": INSTALLATION }]));
    assert_eq!(
        setup_in_browser(&g.w.app, INSTALLATION, &state_of(&fresh), &fresh_cookie).location,
        Some(outcome("connected"))
    );
    assert_eq!(good.keys().len(), 2);
    assert!(view().get("connectionInterrupted").is_none());
}

// TS: hub/convex/github.test.ts:279-287
#[test]
fn a_webhook_with_a_bad_signature_or_with_github_not_set_up_does_nothing() {
    let g = G::new("github-webhook-refused");
    g.w.app.outbound.set_env(&ENV);
    g.connect(&g.project, true);
    assert_eq!(g.send_as("pull_request", pr(PR), None, Some("wrong")), 401);
    let without: Vec<_> = ENV.into_iter().filter(|(k, _)| *k != "GITHUB_WEBHOOK_SECRET").collect();
    g.w.app.outbound.set_env(&without);
    assert_eq!(g.send("pull_request", pr(PR)), 503);
    assert_eq!(g.status(&g.one), "todo");
}

// TS: github.ts:167-173 (connectUrl), http.ts:221-223 and :263-264: with nothing configured, as on the desktop (D1),
// connecting says GitHub is not set up here yet once the project and the person check out, the setup page sends the
// person home, and the webhook answers 503 before it reads anything.
#[test]
fn with_github_not_set_up_here_connecting_says_so_and_both_routes_turn_away() {
    let g = G::new("github-not-set-up");
    let refused = |a: Value| g.w.ui_as(&g.w.app.identity, "github:connectUrl", a).unwrap_err();
    assert_eq!(message(refused(json!({ "projectId": g.project }))), "GitHub is not set up here yet");
    let gone = krnl_core::new_id(krnl_core::Table::Projects);
    assert_eq!(message(refused(json!({ "projectId": gone }))), "No such project");
    let wrong = refused(json!({ "projectId": g.one }));
    assert!(wrong.to_string().contains("ArgumentValidationError"), "{wrong}");
    let (priya, _) = g.priya();
    let theirs = g.w.ui_as(&priya, "github:connectUrl", json!({ "projectId": g.project })).unwrap_err();
    assert_eq!(message(theirs), "Only an owner or admin can connect GitHub");

    let home = get(&g.w.app, &format!("{SETUP_PATH}?installation_id=77&code=abc&state=anything"));
    assert_eq!((home.status, home.location.as_deref(), home.body.as_str()), (302, Some("/"), ""));
    let not_set_up = webhook(&g.w.app, "pull_request", "d-1", SECRET, "{}");
    assert_eq!(not_set_up.status, 503);
    assert_eq!(not_set_up.content_type.as_deref(), Some("application/json"));
    assert_eq!(not_set_up.body, r#"{"error":{"code":"not_configured","message":"GitHub is not set up"}}"#);

    // The webhook reads only its secret: with that alone it takes deliveries, and connecting is still not set up.
    g.w.app.outbound.set_env(&[("GITHUB_WEBHOOK_SECRET", SECRET)]);
    assert_eq!(webhook(&g.w.app, "ping", "d-2", SECRET, "{}").json(), json!({ "result": "pong" }));
    assert_eq!(message(refused(json!({ "projectId": g.project }))), "GitHub is not set up here yet");
    let state = "e30.e30";
    assert_eq!(get(&g.w.app, &format!("{SETUP_PATH}?state={state}")).location.as_deref(), Some("/"));
}

// TS: http.ts:258-281, the answers github.test.ts does not reach: a ping is answered before the body is read as
// JSON, what is not JSON is refused, an event KRNL OS does not use or one with no delivery id is ignored, and a
// delivery id is kept to its first 100 characters.
#[test]
fn the_webhook_answers_a_ping_ignores_what_it_does_not_use_and_refuses_what_is_not_json() {
    let g = G::new("github-webhook-answers");
    g.w.app.outbound.set_env(&ENV);
    let app = &g.w.app;
    let pong = webhook(app, "ping", "d-1", SECRET, "not json");
    assert_eq!((pong.status, pong.json()), (200, json!({ "result": "pong" })));
    assert_eq!(pong.content_type.as_deref(), Some("application/json"));
    let bad = webhook(app, "pull_request", "d-2", SECRET, "not json");
    assert_eq!(bad.status, 400);
    assert_eq!(bad.body, r#"{"error":{"code":"bad_request","message":"Body must be JSON"}}"#);
    let unsigned = HttpRequest::builder().method("POST").uri(WEBHOOK_PATH).body(Body::from("{}")).unwrap();
    let unsigned = fetch(app, unsigned);
    assert_eq!(unsigned.status, 401);
    assert_eq!(unsigned.body, r#"{"error":{"code":"unauthorized","message":"Bad signature"}}"#);

    let star =
        delivery(INSTALLATION, &json!({ "id": 501, "full_name": "krnl/atlas" }), &json!({ "action": "started" }));
    assert_eq!((webhook(app, "star", "d-3", SECRET, &star).status, deliveries(&g)), (202, 0));
    let suspend = delivery(INSTALLATION, &json!({}), &json!({ "action": "suspend" }));
    let ignored = webhook(app, "installation", "", SECRET, &suspend);
    assert_eq!((ignored.status, ignored.json(), deliveries(&g)), (202, json!({ "result": "ignored" }), 0));
    let long = "d".repeat(150);
    let ok = webhook(app, "installation", &long, SECRET, &suspend);
    assert_eq!((ok.status, ok.json()), (200, json!({ "result": "ok" })));
    let kept = g.w.first(Table::GithubDeliveries, &[]).unwrap();
    assert_eq!(kept["deliveryId"], json!("d".repeat(100)));
    // A byte order mark before the JSON is read away, as `req.text()` reads it, and signed without it.
    let marked = format!("\u{feff}{suspend}");
    let req = HttpRequest::builder()
        .method("POST")
        .uri(WEBHOOK_PATH)
        .header("x-github-event", "installation")
        .header("x-github-delivery", "d-5")
        .header("x-hub-signature-256", signature(SECRET, &suspend))
        .body(Body::from(marked))
        .unwrap();
    assert_eq!(fetch(app, req).status, 200);
}

// TS: hub/convex/http.ts:267-280 reads these through Fetch Headers.get.
#[test]
fn the_webhook_joins_repeated_header_values_in_order() {
    let g = G::new("github-repeated-headers");
    g.w.app.outbound.set_env(&ENV);
    let body = delivery(INSTALLATION, &json!({}), &json!({ "action": "suspend" }));
    let signed = signature(SECRET, &body);
    let post = |event, id| {
        HttpRequest::builder()
            .method("POST")
            .uri(WEBHOOK_PATH)
            .header("x-hub-signature-256", &signed)
            .header("x-github-event", event)
            .header("x-github-delivery", id)
    };
    let duplicated_signature =
        post("installation", "first").header("x-hub-signature-256", &signed).body(Body::from(body.clone())).unwrap();
    let refused = fetch(&g.w.app, duplicated_signature);
    assert_eq!(
        (refused.status, refused.json()),
        (401, json!({ "error": { "code": "unauthorized", "message": "Bad signature" } }))
    );

    let duplicated_event =
        post("ping", "first").header("x-github-event", "installation").body(Body::from(body.clone())).unwrap();
    let ignored = fetch(&g.w.app, duplicated_event);
    assert_eq!((ignored.status, ignored.json()), (202, json!({ "result": "ignored" })));
    assert_eq!(deliveries(&g), 0);

    let duplicated_delivery =
        post("installation", "first").header("x-github-delivery", "second").body(Body::from(body)).unwrap();
    assert_eq!(fetch(&g.w.app, duplicated_delivery).status, 200);
    assert_eq!(g.w.first(Table::GithubDeliveries, &[]).unwrap()["deliveryId"], "first, second");
}

// TS ingress: hub/vercel.json:24. The body is capped even when its length is unknown and it is unsigned.
#[test]
fn the_webhook_caps_the_raw_body_at_four_and_a_half_megabytes() {
    let g = G::new("github-webhook-body-limit");
    g.w.app.outbound.set_env(&ENV);
    let app = &g.w.app;
    let at_limit = "a".repeat(4_500_000);
    assert_eq!(webhook(app, "ping", "d", SECRET, &at_limit).status, 200);

    let chunks = [axum::body::Bytes::from(at_limit), axum::body::Bytes::from_static(b"a")];
    let stream = futures_util::stream::iter(chunks.into_iter().map(Ok::<_, std::io::Error>));
    let unsigned = HttpRequest::builder().method("POST").uri(WEBHOOK_PATH).body(Body::from_stream(stream)).unwrap();
    let refused = fetch(app, unsigned);
    assert_eq!((refused.status, refused.body.as_str()), (413, "FUNCTION_PAYLOAD_TOO_LARGE"));
}

// TS: hub/server/handler.ts:247 and :482, with http.ts:219-220 and :260-261: one method on each path, with or without
// trailing slashes, and anything else is no route.
#[test]
fn each_route_takes_its_one_method_with_or_without_a_trailing_slash() {
    let g = G::new("github-routes");
    let app = &g.w.app;
    assert_eq!(get(app, &format!("{SETUP_PATH}/")).location.as_deref(), Some("/"));
    assert_eq!(get(app, &format!("{SETUP_PATH}//")).location.as_deref(), Some("/"));
    assert_eq!(webhook(app, "ping", "d-1", SECRET, "").status, 503);
    let slashed = HttpRequest::builder().method("POST").uri(format!("{WEBHOOK_PATH}/")).body(Body::empty()).unwrap();
    assert_eq!(fetch(app, slashed).status, 503);
    let no_route = r#"{"error":"not_found"}"#;
    let wrong = HttpRequest::builder().method("POST").uri(SETUP_PATH).body(Body::empty()).unwrap();
    assert_eq!((fetch(app, wrong).status, get(app, WEBHOOK_PATH).body.as_str()), (404, no_route));
    let under = get(app, &format!("{SETUP_PATH}/more"));
    assert_eq!((under.status, under.body.as_str()), (404, no_route));
}

// TS: http.ts:224-255, the outcomes github.test.ts does not reach. An installation id that is not a safe whole
// number above 0, or no code, fails before GitHub is asked; GitHub refusing the code, or answering what is not a list
// of installations, fails too; the list is read a hundred at a time, and an account GitHub leaves out is named by the
// installation's number, as a person's.
#[test]
fn the_setup_page_fails_on_a_bad_installation_or_code_and_reads_past_the_first_hundred_installations() {
    let g = G::new("github-setup-outcomes");
    g.w.app.outbound.set_env(&ENV);
    let state = state_of(g.w.ui("github:connectUrl", json!({ "projectId": g.project })).as_str().unwrap());
    let failed = Some(format!("/w/{}/p/{}/changelog?github=failed", g.s.ws, g.project));
    let state_q = encode_component(&state, false);
    let calls = github(&g, json!([]));
    for query in [
        "installation_id=0&code=abc",
        "installation_id=1.5&code=abc",
        "installation_id=--1&code=abc",
        "installation_id=%2B%2B1&code=abc",
        "installation_id=x&code=abc",
        "installation_id=9007199254740992&code=abc",
        "installation_id=77&code=",
        "installation_id=77",
    ] {
        let req = HttpRequest::builder()
            .method("GET")
            .uri(format!("{SETUP_PATH}?{query}&state={state_q}"))
            .header("Cookie", cookie_for_state(&g.w.app, &state))
            .body(Body::empty())
            .unwrap();
        let answer = fetch(&g.w.app, req);
        assert_eq!(answer.location, failed, "{query}");
    }
    assert!(calls.keys().is_empty());

    // GitHub refusing the code.
    g.w.app.outbound.route(Routes::new().on("POST https://github.com/login/oauth/access_token", |_| {
        Ok(Response::of_json(401, &json!({ "error": "bad_verification_code" })))
    }));
    assert_eq!(setup_at(&g.w.app, INSTALLATION, &state).location, failed);
    // An answer with no list, and a list with a null in it before the installation.
    github(&g, Value::Null);
    assert_eq!(setup_at(&g.w.app, INSTALLATION, &state).location, failed);
    github(&g, json!([null, { "id": INSTALLATION }]));
    assert_eq!(setup_at(&g.w.app, INSTALLATION, &state).location, failed);
    // An account name that is not text fails saveInstallation's validator.
    github(&g, json!([{ "id": INSTALLATION, "account": { "login": 7 } }]));
    assert_eq!(setup_at(&g.w.app, INSTALLATION, &state).location, failed);

    // A hundred others on the first page, then the installation, with no account, on the second.
    let first: Vec<Value> = (1000..1100).map(|id| json!({ "id": id, "account": null })).collect();
    let pages = g.w.app.outbound.route(
        Routes::new()
            .json("POST https://github.com/login/oauth/access_token", json!({ "access_token": "user-token" }))
            .json(
                "GET https://api.github.com/user/installations?per_page=100&page=1",
                json!({ "installations": first }),
            )
            .json(
                "GET https://api.github.com/user/installations?per_page=100&page=2",
                json!({ "installations": [{ "id": INSTALLATION }] }),
            ),
    );
    let connected = setup_at(&g.w.app, INSTALLATION, &state);
    assert_eq!(connected.location, Some(format!("/w/{}/p/{}/changelog?github=connected", g.s.ws, g.project)));
    assert_eq!(pages.keys().len(), 3);
    assert_eq!(pages.seen()[1].header_value("authorization"), Some("Bearer user-token"));
    let saved = g.w.first(Table::GithubInstallations, &[]).unwrap();
    assert_eq!((&saved["account"], &saved["accountType"]), (&json!("77"), &json!("User")));
}

// TS: hub/server/handler.test.ts:577 GitHub setup uses the cookie from RPC and refuses it after sign-out or account switch
#[test]
fn github_setup_refuses_the_rpc_cookie_after_the_native_sign_in_ends() {
    let g = G::new("github-setup-session");
    let app = &g.w.app;
    app.outbound.set_env(&ENV);
    let (url, proof) = start_setup(&g, &g.project);
    let state = state_of(&url);
    let routes = github(&g, json!([{ "id": INSTALLATION }]));
    let ok = setup_in_browser(app, INSTALLATION, &state, &proof);
    assert!(ok.location.unwrap().ends_with("github=connected"));

    let user = app
        .store
        .write(|w| {
            let binding =
                w.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(app.identity.token_identifier))])?.unwrap();
            w.delete(Table::DeviceSignIns, binding["_id"].as_str().unwrap())?;
            Ok(binding["userId"].as_str().unwrap().to_owned())
        })
        .unwrap();
    assert_eq!(setup_in_browser(app, INSTALLATION, &state, &proof).location.as_deref(), Some("/"));
    app.store
        .write(|w| {
            krnl_store::sign_in::bind(w, &app.identity.token_identifier, &user, krnl_store::sign_in::Via::Ensure)
        })
        .unwrap();
    assert_eq!(setup_in_browser(app, INSTALLATION, &state, &proof).location.as_deref(), Some("/"));
    assert_eq!(routes.keys().len(), 2);
}
