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
        let world = World::new("member-devmode");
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
        let stream = UnixStream::connect(self.ingress.socket_path()).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        let task = tokio::spawn(connection);
        let mut req = HttpRequest::post(path)
            .header(header::HOST, HOST)
            .header("cf-connecting-ip", "192.0.2.1")
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(origin) = origin {
            req = req.header(header::ORIGIN, origin);
        }
        if let Some(proof) = proof {
            req = req.header(header::AUTHORIZATION, format!("Bearer {proof}"));
        }
        let reply = sender.send_request(req.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        assert_eq!(reply.headers()[header::CACHE_CONTROL], "no-store");
        let status = reply.status().as_u16();
        let bytes = to_bytes(Body::new(reply.into_body()), 65_536).await.unwrap();
        task.await.unwrap().unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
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
    assert_eq!(f.poll(&last, true).await.0, 200);
}
