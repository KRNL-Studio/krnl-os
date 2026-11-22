use super::*;
use crate::functions::world::World;
use crate::public_ingress::{tests::Directory, PublicIngress};
use axum::body::Body;
use axum::http::{Method, Request as HttpRequest};
use hyper_util::rt::TokioIo;
use krnl_core::Table;
use tokio::net::UnixStream;
use tower::ServiceExt;

const HOST: &str = "home.example.test";
const HOME: &str = "https://home.example.test";
const PARENT: &str = "https://preview.example.test";

struct Fixture {
    ingress: PublicIngress,
    _dir: Directory,
    world: World,
    site: String,
}

impl Fixture {
    fn new() -> Self {
        let mut world = World::new("member-devmode");
        let root = krnl_identity::DeviceRoot::generate();
        Arc::get_mut(&mut world.app).unwrap().devmode_signing = Some(devmode::pass::device_keys(&root.to_bytes()));
        let project = world.ok(&world.owner, "projects:create", json!({"workspaceId":world.ws,"name":"Launch"}));
        let site = world.ok(
            &world.owner,
            "devmode:saveSite",
            json!({"projectId":project,"name":"Launch preview","origins":[PARENT]}),
        );
        let dir = Directory::new();
        let mut ingress = PublicIngress::bind(dir.path(), HOST, &world.ws).unwrap();
        ingress.set_profile(Some(world.app.clone()));
        Self { ingress, _dir: dir, world, site: site.as_str().unwrap().into() }
    }

    async fn public(&self, path: &str, body: Value, proof: Option<&str>, origin: Option<&str>) -> (u16, Value) {
        let mut req = HttpRequest::post(path).header(header::CONTENT_TYPE, "application/json");
        if let Some(origin) = origin {
            req = req.header(header::ORIGIN, origin);
        }
        if let Some(proof) = proof {
            req = req.header(header::AUTHORIZATION, format!("Bearer {proof}"));
        }
        let (status, _, bytes) = self.exchange(req, Body::from(body.to_string())).await;
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn exchange(&self, req: axum::http::request::Builder, body: Body) -> (u16, HeaderMap, bytes::Bytes) {
        let stream = UnixStream::connect(self.ingress.socket_path()).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        let task = tokio::spawn(connection);
        let req = req.header(header::HOST, HOST).header("cf-connecting-ip", "192.0.2.1").body(body).unwrap();
        let reply = sender.send_request(req).await.unwrap();
        assert_eq!(reply.headers()[header::CACHE_CONTROL], "no-store");
        let (parts, body) = reply.into_parts();
        let bytes = to_bytes(Body::new(body), 65_536).await.unwrap();
        drop(sender);
        let closed = task.await.unwrap();
        // The ingress can close while the client still writes an oversized body.
        if parts.status != StatusCode::PAYLOAD_TOO_LARGE {
            closed.unwrap();
        }
        (parts.status.as_u16(), parts.headers, bytes)
    }

    async fn connect(&self) -> String {
        let handoff = self.start().await;
        assert_eq!(self.answer(&handoff, true).await.0, 200);
        self.poll(&handoff, false).await.1["token"].as_str().unwrap().into()
    }

    async fn call(&self, token: &str, origin: &str, action: &str, args: Value) -> (u16, Value) {
        self.public(
            "/api/devmode/call",
            json!({"origin":origin, "action":action, "args":args}),
            Some(token),
            Some(HOME),
        )
        .await
    }

    async fn start(&self) -> Value {
        let (status, got) = self.public(START, json!({"site":self.site,"origin":PARENT}), None, Some(HOME)).await;
        assert_eq!(status, 200);
        got
    }

    async fn poll(&self, handoff: &Value, cancel: bool) -> (u16, Value) {
        self.public(POLL, json!({"id":handoff["id"], "cancel":cancel}), handoff["proof"].as_str(), Some(HOME)).await
    }

    async fn local(&self, method: Method, body: Value, authorised: bool) -> (u16, Value) {
        let mut req =
            HttpRequest::builder().method(method).uri(NATIVE).header(header::CONTENT_TYPE, "application/json");
        if authorised {
            req = req.header(header::AUTHORIZATION, format!("Bearer {}", self.world.app.token));
        }
        let response = router()
            .with_state(self.world.app.clone())
            .oneshot(req.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), 65_536).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    async fn answer(&self, handoff: &Value, approve: bool) -> (u16, Value) {
        self.local(
            Method::POST,
            json!({"code":handoff["code"],"answer":{"review":handoff["id"],"approve":approve}}),
            true,
        )
        .await
    }
}

#[tokio::test]
async fn approval_delivers_once_only_to_the_iframe_that_started_it() {
    let f = Fixture::new();
    let handoff = f.start().await;
    let code = &handoff["code"];
    assert_eq!(code.as_str().unwrap().len(), 8);
    assert_eq!(f.local(Method::POST, json!({"code":code}), false).await.0, 401);
    assert_eq!(f.public(NATIVE, json!({"code":code}), Some(&f.world.app.token), Some(HOME)).await.0, 404);
    let (status, shown) = f.local(Method::POST, json!({"code":code}), true).await;
    assert_eq!(status, 200);
    assert_eq!(
        shown,
        json!({"site":"Launch preview","project":"Launch","member":"Rohit","origin":PARENT,"review":handoff["id"]})
    );
    assert_eq!(f.poll(&handoff, false).await.1, json!({"state":"waiting"}));
    assert_eq!(f.answer(&handoff, true).await.1, json!({"state":"approved"}));
    let (status, _) = f.public(POLL, json!({"id":handoff["id"]}), code.as_str(), Some(HOME)).await;
    assert_eq!(status, 404);
    let (status, granted) = f.poll(&handoff, false).await;
    assert_eq!(status, 200);
    assert_eq!(granted["state"], "connected");
    assert!(granted["token"].as_str().unwrap().starts_with(CONNECTION_PREFIX));
    assert_eq!(f.poll(&handoff, false).await.0, 404);
}

#[tokio::test]
async fn denies_wrong_origin_stripped_origin_cancellation_and_outage() {
    let mut f = Fixture::new();
    let target = json!({"site":f.site,"origin":PARENT});
    assert_eq!(f.public(START, target.clone(), None, None).await.0, 403);
    assert_eq!(f.public(START, target.clone(), None, Some(PARENT)).await.0, 403);
    assert_eq!(
        f.public(START, json!({"site":f.site,"origin":"https://wrong.example.test"}), None, Some(HOME)).await.0,
        404
    );
    let a = f.start().await;
    assert_eq!(f.answer(&a, false).await.0, 200);
    assert_eq!(f.poll(&a, false).await.1, json!({"state":"refused"}));
    let b = f.start().await;
    assert_eq!(f.poll(&b, true).await.1, json!({"state":"cancelled"}));
    assert_eq!(f.answer(&b, true).await.0, 404);
    let c = f.start().await;
    f.ingress.set_profile(None);
    assert_eq!(f.public(START, target, None, Some(HOME)).await.0, 503);
    assert_eq!(f.answer(&c, true).await.0, 404);
    f.ingress.set_profile(Some(f.world.app.clone()));
    assert_eq!(f.poll(&c, false).await.0, 404);
}

#[tokio::test]
async fn rechecks_archive_before_approval_and_membership_before_delivery() {
    let f = Fixture::new();
    let before = f.start().await;
    assert_eq!(f.local(Method::POST, json!({"code":before["code"]}), true).await.0, 200);
    f.world.ok(&f.world.owner, "devmode:archiveSite", json!({"siteId":f.site}));
    assert_eq!(f.answer(&before, true).await.0, 404);
    assert_eq!(f.poll(&before, false).await.1, json!({"state":"refused"}));
    f.world.patch(Table::Sites, &f.site, json!({"archived":false}));
    let after = f.start().await;
    assert_eq!(f.answer(&after, true).await.0, 200);
    f.world.patch(Table::Members, &f.world.me, json!({"removed":true}));
    assert_eq!(f.poll(&after, false).await.0, 404);
    f.world.patch(Table::Members, &f.world.me, json!({"removed":false}));
    assert_eq!(f.poll(&after, false).await.0, 404);
}

#[tokio::test]
async fn expired_requests_and_window_limits_clear_the_grant_path() {
    let f = Fixture::new();
    let first = f.start().await;
    for _ in 0..POLLS_PER_REQUEST {
        assert_eq!(f.poll(&first, false).await.0, 200);
    }
    assert_eq!(f.poll(&first, false).await.0, 429);
    for _ in 1..MAX_PENDING {
        f.start().await;
    }
    let target = json!({"site":f.site,"origin":PARENT});
    assert_eq!(f.public(START, target.clone(), None, Some(HOME)).await.0, 429);
    let profile = f.world.app.public_forms.lock().unwrap().as_ref().unwrap().upgrade().unwrap();
    {
        let mut requests = profile.devmode.0.lock().unwrap();
        for pending in &mut requests.pending {
            pending.wall = SystemTime::now() - LIFE;
        }
    }
    assert_eq!(f.answer(&first, true).await.0, 404);
    let last = f.start().await;
    assert_eq!(f.public(START, target, None, Some(HOME)).await.0, 429);
    for _ in 0..POLLS_PER_REQUEST {
        assert_eq!(f.poll(&last, false).await.0, 200);
    }
    assert_eq!(f.poll(&last, false).await.0, 429);
    assert_eq!(f.poll(&last, true).await.0, 200);
}

#[tokio::test]
async fn frame_and_public_pass_use_the_configured_issuer_and_exact_parent() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use p256::ecdsa::{signature::Verifier, Signature, VerifyingKey};

    let f = Fixture::new();
    let frame = HttpRequest::get(format!("/api/devmode/frame?site={}", f.site));
    let (status, headers, html) = f.exchange(frame, Body::empty()).await;
    assert_eq!(status, 200);
    let csp = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(csp.contains(&format!("frame-ancestors {PARENT}")));
    assert!(csp.contains("script-src 'self'"));
    assert!(std::str::from_utf8(&html).unwrap().contains("\"member\":true"));
    assert_eq!(f.exchange(HttpRequest::get("/api/devmode/frame?site=evil&site=other"), Body::empty()).await.0, 400);
    assert_eq!(f.exchange(HttpRequest::get("/devmode-frame.js"), Body::empty()).await.0, 503);

    let token = f.connect().await;
    assert_eq!(f.call(&token, "https://wrong.example.test", "hello", json!({})).await.0, 401);
    let private = f.world.ok(&f.world.owner, "devmode:connect", json!({"siteId":f.site,"origin":PARENT}));
    assert_eq!(f.call(private.as_str().unwrap(), PARENT, "hello", json!({})).await.0, 401);
    assert_eq!(f.call(&token, PARENT, "hello", json!({})).await.1["result"]["site"]["name"], "Launch preview");
    let (_, headers, bytes) = f.exchange(HttpRequest::get("/.well-known/devmode-jwks.json"), Body::empty()).await;
    assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    let jwks: Value = serde_json::from_slice(&bytes).unwrap();
    let key = &jwks["keys"][0];
    assert!(key.get("d").is_none());
    let decode = |s: &str| URL_SAFE_NO_PAD.decode(s).unwrap();
    let mut point = vec![4];
    point.extend(decode(key["x"].as_str().unwrap()));
    point.extend(decode(key["y"].as_str().unwrap()));
    let verify = VerifyingKey::from_sec1_bytes(&point).unwrap();
    let (status, response) = f.call(&token, PARENT, "pass", json!({})).await;
    assert_eq!(status, 200);
    let jwt = response["result"]["token"].as_str().unwrap();
    let (input, signature) = jwt.rsplit_once('.').unwrap();
    verify.verify(input.as_bytes(), &Signature::from_slice(&decode(signature)).unwrap()).unwrap();
    let (header, claims) = input.split_once('.').unwrap();
    let header: Value = serde_json::from_slice(&decode(header)).unwrap();
    let claims: Value = serde_json::from_slice(&decode(claims)).unwrap();
    assert_eq!(header["alg"], "ES256");
    assert_eq!(header["kid"], key["kid"]);
    assert_eq!(claims["iss"], HOME);
    assert_eq!(claims["aud"], PARENT);
    assert_eq!(claims["site"], f.site);
    assert_eq!(claims["sub"], f.world.me);
    assert_eq!(claims["scope"], "devmode");
    assert_eq!(claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(), 300);
}

#[tokio::test]
async fn chunked_call_json_is_capped_before_dispatch() {
    let f = Fixture::new();
    let request = HttpRequest::post("/api/devmode/call").header(header::CONTENT_TYPE, "application/json");
    let chunks = [bytes::Bytes::from(vec![b' '; 64 * 1024]), bytes::Bytes::from_static(b" ")];
    let body = Body::from_stream(futures_util::stream::iter(chunks.into_iter().map(Ok::<_, std::io::Error>)));
    assert_eq!(f.exchange(request, body).await.0, 413);
}

#[tokio::test]
async fn screenshot_spends_a_connection_bound_ticket_and_rechecks_access() {
    use crate::functions::devmode_http::member::{SHOT, SHOT_PROOF};

    let f = Fixture::new();
    let token = f.connect().await;
    let other = f.connect().await;
    let mint = || async {
        let (status, reply) = f.call(&token, PARENT, "upload", json!({})).await;
        assert_eq!(status, 200);
        assert_eq!(reply["result"]["url"], SHOT);
        reply["result"]["ticket"].as_str().unwrap().to_owned()
    };
    let request = |connection: &str, ticket: &str| {
        HttpRequest::post(SHOT)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::ORIGIN, HOME)
            .header(header::AUTHORIZATION, format!("Bearer {connection}"))
            .header(SHOT_PROOF, ticket)
    };

    let proof = mint().await;
    assert_eq!(f.exchange(request(&other, &proof), Body::from("fixture")).await.0, 403);
    let (status, _, answer) = f.exchange(request(&token, &proof), Body::from("fixture")).await;
    assert_eq!(status, 200);
    let answer: Value = serde_json::from_slice(&answer).unwrap();
    let storage =
        f.world.app.store.read(|r| r.get(Table::Storage, answer["storageId"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(storage["grant"], json!({"target":f.site,"owner":f.world.me,"workspace":f.world.ws}));
    assert_eq!(storage["size"], 7);
    assert_eq!(f.exchange(request(&token, &proof), Body::from("fixture")).await.0, 403);

    let proof = mint().await;
    f.world.patch(Table::Members, &f.world.me, json!({"removed":true}));
    assert_eq!(f.exchange(request(&token, &proof), Body::from("fixture")).await.0, 403);
    f.world.patch(Table::Members, &f.world.me, json!({"removed":false}));
    assert_eq!(f.exchange(request(&token, &proof), Body::from("fixture")).await.0, 403);
}

#[tokio::test]
async fn chunked_screenshot_cannot_exceed_eight_mebibytes() {
    use crate::functions::devmode_http::member::{SHOT, SHOT_PROOF};

    let f = Fixture::new();
    let token = f.connect().await;
    let (status, reply) = f.call(&token, PARENT, "upload", json!({})).await;
    assert_eq!(status, 200);
    let proof = reply["result"]["ticket"].as_str().unwrap();
    let request = HttpRequest::post(SHOT)
        .header(header::CONTENT_TYPE, "image/png")
        .header(header::ORIGIN, HOME)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(SHOT_PROOF, proof);
    let chunk = bytes::Bytes::from(vec![0; 1024 * 1024]);
    let body = Body::from_stream(futures_util::stream::iter(
        std::iter::repeat_n(chunk, 8)
            .chain(std::iter::once(bytes::Bytes::from_static(b"x")))
            .map(Ok::<_, std::io::Error>),
    ));
    assert_eq!(f.exchange(request, body).await.0, 413);
}
