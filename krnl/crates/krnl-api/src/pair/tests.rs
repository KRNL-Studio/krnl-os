//! POST /api/pair over HTTP, as a device sends it: handler.test.ts:363 (the per-address limit),
//! mcpIntegration.test.ts:309 (an invited agent pairs, and its code is then used) and
//! deviceNames.test.ts:11 (pairing with what the device found), with the route's own refusals.

use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::Request;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::functions::agent_api::tests::{Studio, World};
use crate::App;

/// One request through the core's router, from `address`, as `serve` hands it over.
async fn post_from(app: &Arc<App>, address: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
    post_via(app, Some(address), headers, body).await
}

/// `post_from`, or with no address, as a router built without `serve`'s addresses has none.
async fn post_via(app: &Arc<App>, address: Option<&str>, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
    let port = app.port.get().copied().unwrap_or(0);
    let mut req = Request::post("/api/pair").header("host", format!("127.0.0.1:{port}"));
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let mut req = req.body(Body::from(body.to_owned())).unwrap();
    if let Some(address) = address {
        let peer: SocketAddr = format!("{address}:50000").parse().unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
    }
    let res = crate::router(app.clone()).oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn post(app: &Arc<App>, body: &str) -> (u16, Value) {
    post_from(app, "127.0.0.1", &[("content-type", "application/json")], body).await
}

fn message(body: &Value) -> &str {
    body["error"]["message"].as_str().unwrap()
}

fn start(w: &World, s: &Studio, extra: Value) -> Value {
    let mut args = json!({ "workspaceId": s.ws, "label": "Grok" });
    args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    w.ui("keys:startPairing", args)
}

// TS: http.ts:172-178: the body must be JSON naming a code and a plain device name.
#[tokio::test]
async fn the_route_checks_its_request_as_today() {
    let w = World::new("pair-route");
    let app = w.app.clone();
    let bad = json!({ "error": { "code": "bad_request", "message": "Send { code, device }" } });
    assert_eq!(
        post(&app, "{nope").await,
        (400, json!({ "error": { "code": "bad_request", "message": "Body must be JSON" } }))
    );
    for body in [
        "null".to_owned(),
        "5".to_owned(),
        r#"{"device":"rog"}"#.to_owned(),
        r#"{"code":5,"device":"rog"}"#.to_owned(),
        r#"{"code":"ABCD","device":"my rog"}"#.to_owned(),
        r#"{"code":"ABCD","device":""}"#.to_owned(),
        format!(r#"{{"code":"ABCD","device":"{}"}}"#, "x".repeat(61)),
    ] {
        assert_eq!(post(&app, &body).await, (400, bad.clone()), "{body}");
    }
    // A code that was never given is refused as a used one is.
    let (status, body) = post(&app, &format!(r#"{{"code":"ABCD","device":"{}"}}"#, "x".repeat(60))).await;
    assert_eq!((status, body["error"]["code"].as_str()), (403, Some("forbidden")));
    assert!(message(&body).starts_with("That code is used or expired."));
}

// TS: handler.test.ts:375: a pairing flood is charged to the address it comes from, so another
// address is not locked out.
#[tokio::test]
async fn pairing_attempts_are_limited_per_address_so_a_flood_from_one_address_leaves_others_alone() {
    let w = World::new("pair-flood");
    let app = w.app.clone();
    let attempt = r#"{"code":"ZZZZZZZZZZZZZZ","device":"attacker"}"#;
    for _ in 0..20 {
        assert_eq!(post_from(&app, "198.51.100.9", &[], attempt).await.0, 403);
    }
    let (status, body) = post_from(&app, "198.51.100.9", &[], attempt).await;
    assert_eq!((status, message(&body)), (403, "Too many tries; wait a minute"));
    assert!(message(&post_from(&app, "203.0.113.20", &[], attempt).await.1).contains("expired"));
}

// TS: clientAddress.ts:24: nothing sits in front of the core, so a forwarded address is whatever
// the caller typed, and only the address the connection came from counts (the Vercel case of
// handler.test.ts:381 does not arise here).
#[tokio::test]
async fn a_forwarded_address_does_not_get_a_flood_round_the_limit() {
    let w = World::new("pair-forwarded");
    let app = w.app.clone();
    let attempt = r#"{"code":"ZZZZZZZZZZZZZZ","device":"attacker"}"#;
    for i in 0..21 {
        let forwarded = format!("198.51.100.{i}");
        let headers = [("x-vercel-forwarded-for", forwarded.as_str()), ("x-forwarded-for", forwarded.as_str())];
        let (status, body) = post_from(&app, "198.51.100.9", &headers, attempt).await;
        assert_eq!(status, 403);
        if i == 20 {
            assert_eq!(message(&body), "Too many tries; wait a minute");
        }
    }
}

/// One request over a real connection to the served core: the status and the body.
async fn send(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let extra: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    (head[9..12].parse().unwrap(), serde_json::from_str(body).unwrap_or(Value::Null))
}

// TS: mcpIntegration.test.ts:309, up to the code being used: an invited agent trades the code for
// its key with one request and no sign-in, then works with that key; the code is then used. Over a
// real connection, so the caller's address reaches the route as `serve` gives it.
#[tokio::test]
async fn an_invited_agent_pairs_with_no_sign_in_then_works_with_its_key_and_the_code_is_used() {
    let w = World::new("pair-invited");
    let s = w.studio("Agent invite workspace");
    let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" });
    let code = start(&w, &s, json!({ "perms": perms, "invited": true }))["code"].as_str().unwrap().to_owned();
    let World { app } = w;
    let (port, task) = crate::serve(app, 0).await.unwrap();
    let origin = format!("http://127.0.0.1:{port}");
    let json = [("content-type", "application/json")];
    let body = format!(r#"{{"code":"{code}","device":"grok"}}"#);

    let (status, paired) = send(port, "POST", "/api/pair", &json, &body).await;
    assert_eq!(status, 200, "{paired}");
    let result = &paired["result"];
    let key = result["key"].as_str().unwrap();
    assert_eq!(
        result,
        &json!({
            "key": key,
            "workspace": "Agent invite workspace",
            "agent": "Grok",
            "mcp": { "url": format!("{origin}/api/mcp"), "headers": { "Authorization": format!("Bearer {key}"), "X-Atlas-Agent": "Grok" } },
            "api": { "url": format!("{origin}/api/agent"), "body": { "agent": "Grok", "action": "checkin", "args": { "doing": "Joined KRNL OS" } } },
            "next": "Keep the key secret. Connect over MCP with the url and headers above, or POST the api body to the api url with \"Authorization: Bearer <key>\". Start with checkin, as \"Grok\".",
        })
    );
    // The reply's api body is a working first call.
    let bearer = format!("Bearer {key}");
    let call = serde_json::to_string(&result["api"]["body"]).unwrap();
    let (status, checked) = send(port, "POST", "/api/agent", &[("Authorization", bearer.as_str())], &call).await;
    assert_eq!((status, checked["result"]["you"].as_str()), (200, Some("Grok")), "{checked}");

    let (status, again) = send(port, "POST", "/api/pair", &json, &body).await;
    assert_eq!(status, 403);
    assert!(message(&again).starts_with("That code is used or expired."));
    // Any other method is a path today's server does not have, and a trailing slash is the same route.
    assert_eq!(send(port, "GET", "/api/pair", &[], "").await, (404, json!({ "error": "not_found" })));
    assert_eq!(send(port, "GET", "/api/pair/", &[], "").await, (404, json!({ "error": "not_found" })));
    let (status, again) = send(port, "POST", "/api/pair/", &json, &body).await;
    assert_eq!(status, 403);
    assert!(message(&again).starts_with("That code is used or expired."));
    task.abort();
}

// TS: deviceNames.test.ts:11 and http.ts:179: what the device found is kept as the route cuts it,
// and the setup page then shows the device arrived.
#[tokio::test]
async fn the_setup_page_sees_the_device_arrive_with_what_it_found() {
    let w = World::new("pair-found");
    let s = w.studio("KRNL");
    let started = start(&w, &s, json!({ "label": "ROG" }));
    let (code, pairing_id) = (started["code"].as_str().unwrap(), started["pairingId"].clone());
    let watch = || w.ui("keys:pairing", json!({ "pairingId": pairing_id }));
    assert_eq!(watch()["state"], "waiting");
    let found = json!([
        { "name": "claude-code", "ready": true },
        { "name": format!("codex{}", "x".repeat(50)), "ready": false, "note": "n".repeat(250) },
        { "name": "cursor", "ready": "yes" },
        { "name": 5, "ready": true },
        "gemini",
    ]);
    // A lower-case code with spaces round it is the same code.
    let body = json!({ "code": format!("  {}  ", code.to_lowercase()), "device": "rog", "found": found }).to_string();
    let (status, paired) = post(&w.app, &body).await;
    assert_eq!(status, 200, "{paired}");
    assert_eq!(paired["result"]["agent"], "ROG");
    assert_eq!(
        watch(),
        json!({
            "state": "connected",
            "device": "rog",
            "found": [
                { "name": "claude-code", "ready": true },
                { "name": format!("codex{}", "x".repeat(35)), "ready": false, "note": "n".repeat(200) },
            ],
        })
    );
    // The key it was given is a device key: its tools' agents answer at that device.
    let key = paired["result"]["key"].as_str().unwrap();
    let hash = crate::functions::agent_api::tests::sha256(key);
    assert_eq!(w.ok(&hash, "claude-code@rog", "checkin", json!({}))["you"], "claude-code@rog");
}

// lib.rs serve: a request over a real connection is charged to the address it came from. A flood
// over the socket uses up 127.0.0.1's allowance, not that of a caller with no known address.
#[tokio::test]
async fn the_served_core_charges_a_pairing_to_the_address_its_connection_came_from() {
    let w = World::new("pair-socket");
    let app = w.app.clone();
    let World { app: served } = w;
    let (port, task) = crate::serve(served, 0).await.unwrap();
    let attempt = r#"{"code":"ZZZZZZZZZZZZZZ","device":"attacker"}"#;
    // The allowance refills one try every three seconds, so a slow runner may need a few more.
    let limited = "Too many tries; wait a minute";
    let mut tries = 0;
    while message(&send(port, "POST", "/api/pair", &[], attempt).await.1) != limited {
        tries += 1;
        assert!(tries < 40, "the socket's address was never limited");
    }
    assert!(tries >= 20, "limited after {tries} tries");
    assert_eq!(message(&post_from(&app, "127.0.0.1", &[], attempt).await.1), limited);
    assert!(message(&post_via(&app, None, &[], attempt).await.1).contains("expired"));
    task.abort();
}

// TS: http.ts:192 `code.slice(0, 40)`: a cut through an emoji keeps half of it, so a good code
// padded out to the cut is refused, and the same code with nothing after it still pairs.
#[tokio::test]
async fn a_code_cut_through_an_emoji_is_refused_as_today() {
    let w = World::new("pair-cut");
    let s = w.studio("KRNL");
    let code = start(&w, &s, json!({}))["code"].as_str().unwrap().to_owned();
    let padded = format!("{code}{}\u{1F600}", " ".repeat(39 - code.len()));
    let (status, body) = post(&w.app, &json!({ "code": padded, "device": "rog" }).to_string()).await;
    assert_eq!(status, 403);
    assert!(message(&body).starts_with("That code is used or expired."));
    let (status, paired) = post(&w.app, &json!({ "code": code, "device": "rog" }).to_string()).await;
    assert_eq!(status, 200, "{paired}");
}

// TS: keys.ts:95 runs in one transaction, so a code is traded once. Two devices sending it at the
// same moment get one key between them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_code_sent_twice_at_once_gives_one_key() {
    let w = World::new("pair-race");
    let s = w.studio("KRNL");
    let code = start(&w, &s, json!({}))["code"].as_str().unwrap().to_owned();
    let body = json!({ "code": code, "device": "rog" }).to_string();
    let tries = (0..4).map(|_| post(&w.app, &body));
    let statuses: Vec<u16> =
        futures_util::future::join_all(tries).await.into_iter().map(|(status, _)| status).collect();
    assert_eq!(statuses.iter().filter(|s| **s == 200).count(), 1, "{statuses:?}");
    assert!(statuses.iter().all(|s| *s == 200 || *s == 403), "{statuses:?}");
}
