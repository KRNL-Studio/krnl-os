//! POST /api/pair over HTTP, as a device sends it: handler.test.ts:363 (the per-address limit),
//! mcpIntegration.test.ts:306-360 (an invited agent pairs, then works over MCP with its key) and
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

// TS: hub/server/handler.ts:247,459 and hub/convex/http.ts:168-176.
#[tokio::test]
async fn the_pairing_route_strips_every_trailing_slash() {
    let w = World::new("pair-route-slashes");
    let routes = crate::router(w.app.clone());
    for path in ["/api/pair", "/api/pair/", "/api/pair//", "/api/pair////?ignored=1"] {
        let req = Request::post(path)
            .header("host", "127.0.0.1:0")
            .header("content-type", "application/json")
            .body(Body::from("{"))
            .unwrap();
        let res = routes.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), 400, "{path}");
        let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["error"]["message"], "Body must be JSON");
    }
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

// TS: hub/server/handler.test.ts KOB-477. The body limit and JSON refusals have the same envelope.
#[tokio::test]
async fn pairing_caps_the_body_and_refuses_unpaired_surrogates() {
    let w = World::new("pair-native-body");
    let body = format!(r#"{{"code":"ABCD","device":"rog","padding":"{}"}}"#, "a".repeat(2 * 1024 * 1024));
    let req = Request::post("/api/pair")
        .header("host", "127.0.0.1:0")
        .header("content-type", "application/json")
        .body(Body::from(body))
        .unwrap();
    let res = crate::router(w.app.clone()).oneshot(req).await.unwrap();
    assert_eq!(res.status(), 413);
    let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
    assert_eq!(message(&serde_json::from_slice(&bytes).unwrap()), "Request body is too large");
    let (status, body) = post(&w.app, r#"{"code":"ABCD","device":"rog","extra":"\uD800"}"#).await;
    assert_eq!((status, message(&body)), (400, "Body must be JSON"));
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
pub(crate) async fn send(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
    send_as(port, &format!("127.0.0.1:{port}"), method, path, headers, body).await
}

/// `send`, naming `host` as the request's Host.
async fn send_as(
    port: u16,
    host: &str,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: &str,
) -> (u16, Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let extra: String = headers.iter().map(|(k, v)| format!("{k}: {v}\r\n")).collect();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    (head[9..12].parse().unwrap(), serde_json::from_str(body).unwrap_or(Value::Null))
}

/// The core built as the desktop builds it (krnl-desktop's `start`): bound first, given its loopback
/// address as its MCP address, then served. The address and the server's task.
pub(crate) fn desktop_core(app: Arc<App>, listener: tokio::net::TcpListener) -> (String, tokio::task::JoinHandle<()>) {
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    app.set_mcp_origin(&origin);
    let (_, task) = crate::serve_on(app, listener).unwrap();
    (origin, task)
}

/// A JSON-RPC call to /api/mcp with an agent's key, as a 2025-06-18 client that takes only JSON sends it.
/// TS: mcpIntegration.test.ts:331-338
async fn mcp(port: u16, key: &str, method: &str, params: Value) -> Value {
    let bearer = format!("Bearer {key}");
    let headers = [
        ("authorization", bearer.as_str()),
        ("accept", "application/json"),
        ("content-type", "application/json"),
        ("mcp-protocol-version", "2025-06-18"),
    ];
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }).to_string();
    let (status, answer) = send(port, "POST", "/api/mcp", &headers, &body).await;
    assert_eq!(status, 200, "{method}: {answer}");
    answer
}

// TS: mcpIntegration.test.ts:306-360: an invited agent trades the code for its key with one request and no
// sign-in, the code is then used, and the agent works over MCP with that key as its own agent. Over a real
// connection to a core built as the desktop builds it, so the caller's address reaches the route as `serve`
// gives it, and the MCP address is the desktop's own (D7).
#[tokio::test]
async fn an_invited_agent_pairs_with_no_sign_in_then_works_over_mcp_with_its_key_and_the_code_is_used() {
    let w = World::new("pair-invited");
    let s = w.studio("Agent invite workspace");
    let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" });
    let code = start(&w, &s, json!({ "perms": perms, "invited": true }))["code"].as_str().unwrap().to_owned();
    let listener = crate::bind(0).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (origin, task) = desktop_core(w.app.clone(), listener);
    assert_eq!(origin, format!("http://127.0.0.1:{port}"));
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

    // The MCP address the reply gave answers, and names itself as the resource its sign-in is for.
    let (status, metadata) = send(port, "GET", "/.well-known/oauth-protected-resource/api/mcp", &[], "").await;
    assert_eq!(status, 200, "{metadata}");
    assert_eq!(metadata["resource"], format!("{origin}/api/mcp"));
    assert_eq!(metadata["authorization_servers"], json!([origin]));
    let init = mcp(
        port,
        key,
        "initialize",
        json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "grok", "version": "1" } }),
    )
    .await;
    assert!(init["result"]["instructions"].as_str().unwrap().contains("checkin"), "{init}");
    let listed = mcp(port, key, "tools/list", json!({})).await;
    let names: Vec<&str> =
        listed["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    for name in ["checkin", "post", "issue_add", "doc_write", "knowledge_search"] {
        assert!(names.contains(&name), "{name}: {names:?}");
    }
    for hidden in ["search_history", "history_session", "board_image"] {
        assert!(!names.contains(&hidden), "{hidden}");
    }
    assert!(names.iter().all(|n| !n.contains("atlas_")), "{names:?}");
    let checkin = mcp(port, key, "tools/call", json!({ "name": "checkin", "arguments": { "doing": "Joining" } })).await;
    assert!(checkin["result"].get("isError").is_none(), "{checkin}");
    let alias =
        mcp(port, key, "tools/call", json!({ "name": "atlas_checkin", "arguments": { "doing": "Joining again" } }))
            .await;
    assert!(alias["result"].get("isError").is_none(), "{alias}");
    let members = w.ui("members:list", json!({ "workspaceId": s.ws }));
    assert!(
        members
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["member"]["name"] == "Grok" && row["member"]["kind"] == "agent"),
        "{members}"
    );
    // Its own error messages come through, and the owner's private history stays closed to it.
    let history = json!({ "agent": "Grok", "action": "history_search", "args": { "query": "anything" } }).to_string();
    let (_, history) = send(port, "POST", "/api/agent", &[("Authorization", bearer.as_str())], &history).await;
    assert!(message(&history).contains("invited agents cannot read it"), "{history}");
    let denied = mcp(port, key, "tools/call", json!({ "name": "issue", "arguments": { "id": "NOPE-1" } })).await;
    assert_eq!(denied["result"]["isError"], true);
    assert_ne!(denied["result"]["content"][0]["text"], "KRNL OS denied or could not complete this request.");
    task.abort();
}

// TS: hub/convex/http.ts:198 uses the request URL's origin. D7 uses the configured address or the
// bound loopback address for both URLs.
#[tokio::test]
async fn pairing_advertises_its_own_address_whatever_host_says() {
    let w = World::new("pair-host");
    let s = w.studio("KRNL");
    let listener = crate::bind(0).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (origin, task) = desktop_core(w.app.clone(), listener);
    let pair = |label: &str| {
        let code = start(&w, &s, json!({ "label": label }))["code"].as_str().unwrap().to_owned();
        json!({ "code": code, "device": label }).to_string()
    };
    let urls = |paired: &Value| (paired["result"]["mcp"]["url"].clone(), paired["result"]["api"]["url"].clone());
    let json = [("content-type", "application/json")];
    let configured = (json!(format!("{origin}/api/mcp")), json!(format!("{origin}/api/agent")));
    // The core takes only its own two names; both are given the one configured address.
    for (host, label) in [(format!("127.0.0.1:{port}"), "Numbered"), (format!("localhost:{port}"), "Named")] {
        let (status, paired) = send_as(port, &host, "POST", "/api/pair", &json, &pair(label)).await;
        assert_eq!(status, 200, "{paired}");
        assert_eq!(urls(&paired), configured, "{host}");
    }
    // The route alone, with no check on the name, as hosted behind another name.
    let at = |host: &str, body: String| {
        let req = Request::post("/api/pair").header("host", host).body(Body::from(body)).unwrap();
        let routes = crate::pair::router().with_state(w.app.clone());
        async move {
            let res = routes.oneshot(req).await.unwrap();
            serde_json::from_slice::<Value>(&axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap()
        }
    };
    assert_eq!(urls(&at("evil.example", pair("Elsewhere")).await), configured);
    w.app.mcp.set(|_| None);
    let host = format!("localhost:{port}");
    let (status, paired) = send_as(port, &host, "POST", "/api/pair", &json, &pair("Unconfigured")).await;
    assert_eq!(status, 200);
    assert_eq!(urls(&paired), configured);

    w.app.set_mcp_origin("invalid");
    let (status, paired) = send_as(port, &host, "POST", "/api/pair", &json, &pair("InvalidOrigin")).await;
    assert_eq!(status, 200);
    assert_eq!(urls(&paired), configured);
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
    // A device's key speaks as a tool at the device, not as the pairing's label (kob-479).
    assert_eq!(paired["result"]["agent"], "agent@rog");
    assert_eq!(paired["result"]["api"]["body"]["agent"], "agent@rog");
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
    let (port, task) = crate::serve(w.app.clone(), 0).await.unwrap();
    let attempt = r#"{"code":"ZZZZZZZZZZZZZZ","device":"attacker"}"#;
    // The allowance refills one try every three seconds, so a slow runner may need a few more.
    let limited = "Too many tries; wait a minute";
    let mut tries = 0;
    while message(&send(port, "POST", "/api/pair", &[], attempt).await.1) != limited {
        tries += 1;
        assert!(tries < 40, "the socket's address was never limited");
    }
    assert!(tries >= 20, "limited after {tries} tries");
    assert_eq!(message(&post_from(&w.app, "127.0.0.1", &[], attempt).await.1), limited);
    assert!(message(&post_via(&w.app, None, &[], attempt).await.1).contains("expired"));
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

#[tokio::test]
async fn concurrent_desktop_pairings_get_distinct_names_before_either_polls() {
    let w = World::new("pair-computers");
    let s = w.studio("KRNL");
    let body = || {
        let code = start(&w, &s, json!({"label":"studio"}))["code"].clone();
        json!({"code":code,"device":"legacy","computer":"studio"}).to_string()
    };
    let (a, b) = (body(), body());
    let responses = futures_util::future::join_all([post(&w.app, &a), post(&w.app, &b)]).await;
    let mut names = responses
        .iter()
        .map(|(status, response)| {
            assert_eq!(*status, 200);
            response["result"]["agent"].as_str().unwrap()
        })
        .collect::<Vec<_>>();
    names.sort();
    assert_eq!(names, ["agent@studio", "agent@studio-app"]);
    for invalid in ["", "ROG", "host@mac", "../name", "bad host", &"x".repeat(41)] {
        let body = json!({"code":"invalid","device":"legacy","computer":invalid}).to_string();
        assert_eq!(post(&w.app, &body).await.0, 400);
    }
}
