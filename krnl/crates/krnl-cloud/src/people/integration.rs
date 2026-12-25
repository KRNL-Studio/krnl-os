use super::gateway_tests::{json_body, json_post, Server, ALICE, ALPHA};
use super::*;
use crate::providers::secrets::WorkspaceSecrets;
use crate::providers::tests::{Escrow, ProvisioningCloud};
use axum::routing::delete;
use futures_util::{StreamExt as _, TryStreamExt as _};
use krnl_api::hosted::provisioning::{bind_workspace, bootstrap_for_test, WorkspaceBootstrap};
use krnl_api::remote_auth::{RemoteAuth, WorkosConfig};
use std::sync::atomic::AtomicBool;
use tokio::sync::Notify;
use tokio::time::timeout;

#[path = "guests.rs"]
mod guests;
#[path = "staying.rs"]
mod staying;

const ORG: &str = "org_team";
const TENANT: &str = "https://alpha.krnlcloud.test";
const WS: Uuid = Uuid::from_u128(42);

struct Team {
    h: Harness,
    former: String,
    launch: String,
    research: String,
    gateway: Server,
    provider: Server,
    _jwks: Server,
    _core: Server,
    mail: Arc<Mutex<HashMap<String, Value>>>,
    escrow: Arc<Escrow>,
    departed: Arc<AtomicBool>,
    org_missing: Arc<AtomicBool>,
    outage: Arc<AtomicBool>,
    uploading: Arc<Notify>,
    lose_reply: Arc<AtomicBool>,
    /// Answer about sharing as a core from before levels did.
    old_core: Arc<AtomicBool>,
    org: Option<&'static str>,
}

fn profile(user: &str) -> Value {
    let name = user.trim_start_matches("user_");
    json!({"id":user,"email":format!("{name}@example.test"),"email_verified":true,
        "first_name":format!("  {name}  "),"last_name":"  Example  "})
}

fn membership(user: &str) -> Value {
    json!({"id":format!("om_{user}"),"organization_id":ORG,"user_id":user,"status":"active","role":{"slug":"member"}})
}

fn invite_link(mail: &Value) -> String {
    mail["text"].as_str().unwrap().lines().last().unwrap().to_owned()
}

fn repository() -> PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

impl Team {
    /// A person's walk in a real browser, through the verify skill.
    async fn walk(&self, script: &'static str, flags: &'static [&'static str]) {
        let gateway = self.gateway.address.to_string();
        let provider = self.provider.address.to_string();
        let former = self.former.clone();
        let result = tokio::task::spawn_blocking(move || {
            std::process::Command::new("node")
                .current_dir(repository())
                .args([".claude/skills/verify/atlas-verify.mjs", "run", script])
                .args(flags)
                .env("TEST_GATEWAY", gateway)
                .env("TEST_FORMER", former)
                .env("TEST_AUTH", provider)
                .status()
        })
        .await
        .unwrap()
        .unwrap();
        assert!(result.success());
    }

    async fn start(ui: Option<PathBuf>) -> Self {
        Self::with_admission(ui, Admission::Invite).await
    }

    async fn with_admission(ui: Option<PathBuf>, admission: Admission) -> Self {
        Self::setup(ui, admission, false).await
    }

    async fn setup(ui: Option<PathBuf>, admission: Admission, bring_in: bool) -> Self {
        Self::build(ui, admission, bring_in, Some(ORG)).await
    }

    /// One owner, one seat and no organisation.
    async fn solo() -> Self {
        Self::build(None, Admission::Invite, false, None).await
    }

    async fn build(ui: Option<PathBuf>, admission: Admission, bring_in: bool, org: Option<&'static str>) -> Self {
        let mut h = Harness::admitting(admission);
        h.app = Router::new();
        let mail = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
        let inbox = mail.clone();
        let reader = mail.clone();
        let auth = h.workos.clone();
        let departed = Arc::new(AtomicBool::new(false));
        let missing = departed.clone();
        let outage = Arc::new(AtomicBool::new(false));
        let offline = outage.clone();
        let org_missing = Arc::new(AtomicBool::new(false));
        let wrong_environment = org_missing.clone();
        let provider = Server::start(
            Router::new()
                .route(
                    "/organizations/{id}",
                    get(move |Path(id): Path<String>| async move {
                        assert_eq!(id, ORG);
                        if wrong_environment.load(Ordering::SeqCst) {
                            StatusCode::NOT_FOUND.into_response()
                        } else {
                            Json(json!({"id":ORG,"external_id":WS.to_string()})).into_response()
                        }
                    }),
                )
                .route(
                    "/user_management/organization_memberships",
                    get(|| async { Json(json!({"data":[],"list_metadata":{"after":null}})) }).post(
                        |Json(data): Json<Value>| async move {
                            assert_eq!(data["role_slug"], "member");
                            assert_eq!(data["organization_id"], ORG);
                            Json(membership(data["user_id"].as_str().unwrap()))
                        },
                    ),
                )
                .route(
                    "/user_management/organization_memberships/{id}",
                    delete(|| async { StatusCode::NO_CONTENT }).get(move |Path(id): Path<String>| async move {
                        if offline.load(Ordering::SeqCst) {
                            StatusCode::BAD_GATEWAY.into_response()
                        } else if missing.load(Ordering::SeqCst) {
                            StatusCode::NOT_FOUND.into_response()
                        } else {
                            Json(membership(id.strip_prefix("om_").unwrap())).into_response()
                        }
                    }),
                )
                .route(
                    "/mail",
                    post(move |Json(data): Json<Value>| async move {
                        let address = data["to"][0].as_str().unwrap();
                        inbox.lock().unwrap().insert(address.to_owned(), data);
                        StatusCode::OK
                    }),
                )
                .route(
                    "/mail/{user}",
                    get(move |Path(user): Path<String>| async move {
                        reader.lock().unwrap().get(&format!("{user}@example.test")).map(invite_link).unwrap_or_default()
                    }),
                )
                .route(
                    "/authorize/{user}",
                    get(move |Path(user): Path<String>, Query(args): Query<HashMap<String, String>>| async move {
                        let flow = Flow {
                            state: args["state"].clone(),
                            challenge: args["code_challenge"].clone(),
                            cookie: String::new(),
                        };
                        let code = auth.code_for_profile(&flow, &user, profile(&user), |claims| {
                            claims["auth_time"] = json!(now())
                        });
                        refresh(&auth, &user);
                        format!("{REDIRECT}?code={code}&state={}", flow.state)
                    }),
                ),
        )
        .await;
        let escrow = Arc::new(Escrow::default());
        let secrets = WorkspaceSecrets::escrow(WS, &*escrow).await.unwrap();
        let mut worker = provisioning::tests::Fixture::worker(&ProvisioningCloud::new(), &escrow, false, None);
        // Solo must never ask WorkOS about an organisation: nothing answers there.
        let nobody = std::net::SocketAddr::from(([127, 0, 0, 1], 1));
        worker.workos = providers::workos::Client::loopback(if org.is_some() { provider.address } else { nobody });
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.provisioning = Some(Arc::new(worker));
        let mut sender = email::Resend::read(|key| match key {
            "KRNL_CLOUD_RESEND_API_KEY" => Some(random_token()),
            "KRNL_CLOUD_RESEND_FROM" => Some("Cloud <notices@example.test>".into()),
            _ => None,
        })
        .unwrap();
        sender.set_test_endpoint(format!("http://{}/mail", provider.address));
        state.sender = Some(sender);
        h.app = dashboard_router(h.state.clone());
        let keys = h.workos.jwks();
        let jwks = Server::start(Router::new().route("/jwks", get(move || async move { keys }))).await;
        let path = h._dir.path().join("team.db");
        let mut store = krnl_store::Store::open_for_test(&path, secrets.db_key()).unwrap();
        let imported = if bring_in {
            let rows = provisioning::bring_in::tests::import_team(&store, ALICE, WS);
            drop(krnl_api::snapshot::bring_in::prepare(store).unwrap());
            store = krnl_store::Store::open_for_test(&path, secrets.db_key()).unwrap();
            Some(rows)
        } else {
            None
        };
        bind_workspace(&store, Some(WS), !bring_in).unwrap();
        let mut core = krnl_api::App::new(
            store,
            krnl_api::rpc::Identity { token_identifier: ALICE.into(), name: "Alice".into(), email: String::new() },
            ui,
        );
        let mut config = WorkosConfig::new(format!("http://{}/jwks", jwks.address).parse().unwrap(), ISSUER);
        config.org_id = org.map(String::from);
        config.subject = org.is_none().then(|| ALICE.into());
        config.admin_roles = vec!["admin".into()];
        core.install_remote_auth(RemoteAuth::workos(config, Some(secrets.admin_token())).unwrap());
        core.set_allowed_hosts(vec![ALPHA.into()]);
        core.set_public_origin(TENANT.parse().unwrap());
        // krnl-serve takes this from the public origin.
        core.set_mcp_origin(TENANT);
        core.set_session_origin(ORIGIN.into());
        core.set_provisioned_workspace(Some(WS));
        let (former, launch, research) = if let Some(rows) = imported {
            use krnl_api::storage_s3::{S3Config, MULTIPART_THRESHOLD, PART_BYTES};
            core.install_maintenance(*secrets.db_key()).unwrap();
            core.install_blob_store(S3Config {
                endpoint: format!("http://{}/", provider.address).parse().unwrap(),
                bucket: "team".into(),
                prefix: format!("workspaces/{WS}"),
                access_key_id: "fixture".into(),
                secret_access_key: random_token(),
                region: "auto".into(),
                multipart_threshold: MULTIPART_THRESHOLD,
                part_bytes: PART_BYTES,
                legacy_bucket: None,
            });
            assert!(core.read_only());
            core.set_read_only(false).unwrap();
            rows
        } else {
            bootstrap_for_test(
                &core,
                WorkspaceBootstrap {
                    workspace_id: WS,
                    owner_subject: ALICE.into(),
                    organisation: org.map(String::from),
                    name: "Studio".into(),
                    seed: None,
                    verification: None,
                },
            )
            .unwrap()
        };
        let uploading = Arc::new(Notify::new());
        let first = uploading.clone();
        let lose_reply = Arc::new(AtomicBool::new(false));
        let lost = lose_reply.clone();
        let old_core = Arc::new(AtomicBool::new(false));
        let old = old_core.clone();
        let routes = krnl_api::router(Arc::new(core)).layer(middleware::from_fn(move |req: Request, next: Next| {
            let first = first.clone();
            let req = if req.uri().path() == "/api/storage/upload" {
                req.map(|body| Body::from_stream(body.into_data_stream().inspect_ok(move |_| first.notify_one())))
            } else {
                req
            };
            let drop_reply =
                req.uri().path() == krnl_api::hosted::provisioning::PEOPLE_PATH && lost.swap(false, Ordering::SeqCst);
            let says_nothing =
                req.uri().path() == krnl_api::hosted::provisioning::PROJECTS_PATH && old.load(Ordering::SeqCst);
            async move {
                let reply = next.run(req).await;
                if says_nothing && reply.status().is_success() {
                    return StatusCode::NO_CONTENT.into_response();
                }
                if drop_reply {
                    assert!(reply.status().is_success());
                    return StatusCode::BAD_GATEWAY.into_response();
                }
                reply
            }
        }));
        let core = Server::start(routes).await;
        let conn = h.conn();
        let owner = db::ensure_account(&conn, ALICE, Some("alice@example.test"), AUTH_TIME).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id,slug,owner_id,display_name,plan,seats,region,billing_state,
            access_state,observed_state,generation,created_at,billing_access_until,workos_org_id)
            VALUES (?1,'alpha',?2,'Studio',iif(?5 IS NULL,'solo','team'),iif(?5 IS NULL,1,2),'sin','trialing','active',
            'ready',1,?3,?4,?5)",
            params![WS.to_string(), owner, AUTH_TIME, ACCESS_UNTIL, org],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources(workspace_id,upstream_addr,provision_step,provision_generation)
            VALUES(?,?,'complete',1)",
            params![WS.to_string(), core.address.to_string()],
        )
        .unwrap();
        let gateway = Server::start(h.app.clone()).await;
        Self {
            h,
            former,
            launch,
            research,
            gateway,
            provider,
            _jwks: jwks,
            _core: core,
            mail,
            escrow,
            departed,
            org_missing,
            outage,
            uploading,
            lose_reply,
            old_core,
            org,
        }
    }

    fn refresh(&self, user: &str) {
        refresh_in(&self.h.workos, user, self.org);
    }

    async fn open(&self, user: &str, cookie: &str) -> String {
        self.open_as(user, cookie, &json!({})).await
    }

    /// `says` is what WorkOS answers about them now, where it is not the usual profile.
    async fn open_as(&self, user: &str, cookie: &str, says: &Value) -> String {
        let dashboard = self.h.dashboard(cookie).await;
        let path = format!("/workspaces/{WS}/open");
        assert!(dashboard.contains(&path));
        if user != ALICE {
            assert!(!dashboard.contains(&format!("/workspaces/{WS}/manage")));
        }
        self.refresh(user);
        for (field, value) in says.as_object().unwrap() {
            self.h.workos.refresh_grant.lock().unwrap().as_mut().unwrap().user[field] = value.clone();
        }
        let issued = self.gateway.send(post_request(&path, cookie, ORIGIN, Some(csrf(&dashboard)), Value::Null)).await;
        assert_eq!(issued.status(), StatusCode::OK);
        let handle = json_body(issued).await["handoff"].clone();
        let exchange = || json_post(ALPHA, "/auth/session", ORIGIN, json!({"handoff":handle}));
        let mut request = exchange();
        request.headers_mut().insert(krnl_api::remote_auth::cloud_profile::HEADER, HeaderValue::from_static("forged"));
        let res = self.gateway.send(request).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(self.gateway.send(exchange()).await.status(), StatusCode::NOT_FOUND);
        issued_host_cookie(&res.map(Body::new), "__Host-krnl_session", "SameSite=None")
    }

    async fn change(&self, cookie: &str, action: Value) -> StatusCode {
        let mut request = json_post(ALPHA, people::PATH, TENANT, action);
        request.headers_mut().insert(header::COOKIE, cookie.parse().unwrap());
        request.headers_mut().insert("x-krnl-people", HeaderValue::from_static("1"));
        self.gateway.send(request).await.status()
    }

    async fn proof(&self, cookie: Option<&str>, device: Option<&str>, user: &str, at: i64) -> StatusCode {
        let mut request =
            bare(Method::POST, people::PATH, device, cookie, json!({"action":"delete","confirm":EMAIL}).to_string());
        request.headers_mut().insert("x-krnl-people", HeaderValue::from_static("1"));
        let reply = self.gateway.send(request).await;
        assert_eq!(reply.status(), StatusCode::FORBIDDEN);
        let reply = json_body(reply).await;
        let check = reply["reauth"].as_str().unwrap().split_once("?check=").unwrap().1;
        let mut response = self.h.request(form_request("/reauth", "", ORIGIN, None, &[("check", check)])).await;
        let url = provider_url(&mut response, "Sign in again").await;
        assert!(url.query_pairs().any(|(key, value)| key == "max_age" && value == "0"));
        let flow = Harness::read_flow(&response, url.as_str(), false);
        let code = self.h.workos.code_for_profile(&flow, user, profile(user), |claims| claims["auth_time"] = json!(at));
        self.h.request(flow.callback(&code)).await.status()
    }

    async fn join_member(&self, owner: &str) -> (String, String) {
        let invite = json!({"action":"invite","role":"member","email":EMAIL});
        assert_eq!(self.change(owner, invite).await, StatusCode::NO_CONTENT);
        let link = invite_link(&self.mail.lock().unwrap()[EMAIL]);
        let accepted = self.accept(&link, "user_shared", true).await;
        assert_eq!(accepted.status(), StatusCode::SEE_OTHER);
        let id = self.h.conn().query_row("SELECT id FROM cloud_people WHERE email=?", [EMAIL], |r| r.get(0)).unwrap();
        (id, issued_cookie(&accepted, SESSION_COOKIE))
    }

    async fn desktop_token(&self) -> String {
        self.refresh("user_shared");
        device_tests::team_token(&self.h, self.gateway.address, "user_shared", &WS.to_string()).await
    }

    async fn rpc(&self, token: &str, kind: &str, path: &str, args: Value) -> Value {
        let body = json!({"calls":[{"kind":kind,"path":path,"args":args}]});
        let request = device_request(token, Method::POST, "/api/rpc", body.to_string());
        let response = self.gateway.send(request).await;
        assert_eq!(response.status(), StatusCode::OK);
        json_body(response).await["results"][0].take()
    }

    async fn realtime_pass(&self, token: &str) -> Value {
        let request = bare(Method::POST, "/api/realtime-token", Some(token), None, "{}");
        json_body(self.gateway.send(request).await).await["pass"]["token"].clone()
    }

    async fn member_workspace(&self, token: &str) -> Value {
        let mine = self.rpc(token, "query", "workspaces:mine", json!({})).await;
        assert_eq!(mine["value"][0]["role"], "member");
        mine["value"][0]["_id"].clone()
    }

    async fn board(&self, token: &str, ws: &Value) -> Value {
        let board = self.rpc(token, "mutation", "boards:create", json!({"workspaceId":ws})).await;
        assert_eq!(board["status"], "success");
        json!({"boardId":board["value"]})
    }

    async fn accept(&self, link: &str, user: &str, verified: bool) -> Response {
        let invite = link.split_once('#').unwrap().1;
        let mut res = self.h.request(post_request("/signup", "", ORIGIN, None, json!({"invite":invite}))).await;
        let body = std::mem::replace(res.body_mut(), Body::empty());
        let url: String = serde_json::from_slice(&to_bytes(body, 4096).await.unwrap()).unwrap();
        let flow = Harness::read_flow(&res, &url, false);
        let mut p = profile(user);
        p["email_verified"] = json!(verified);
        let code = self.h.workos.code_for_profile(&flow, user, p, |_| {});
        self.h.request(flow.callback(&code)).await
    }
}

fn refresh(workos: &FakeWorkos, user: &str) {
    refresh_in(workos, user, Some(ORG));
}

fn refresh_in(workos: &FakeWorkos, user: &str, org: Option<&str>) {
    let mut claims = FakeWorkos::claims(user, SID, ACCESS_UNTIL);
    if let Some(org) = org {
        claims["org_id"] = json!(org);
        claims["role"] = json!(if user == ALICE { "admin" } else { "member" });
    }
    // WorkOS supplies the profile in the response user, outside the JWT.
    workos.allow_refresh_with_claims(REFRESH, claims, user, org, REFRESH);
    workos.refresh_grant.lock().unwrap().as_mut().unwrap().user = profile(user);
}

fn device_request(token: &str, method: Method, path: &str, body: impl Into<Body>) -> Request {
    Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, ALPHA)
        .header(header::ORIGIN, TENANT)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.into())
        .unwrap()
}

fn board_upload(token: &str, link: &Value, body: impl Into<Body>) -> Request {
    let url = Url::parse(link["value"].as_str().unwrap()).unwrap();
    device_request(token, Method::POST, &url[url::Position::BeforePath..], body)
}

fn attachment(token: &str, session: &Value, finish: bool) -> Request {
    let (method, action, bytes) = if finish { (Method::POST, "finish", "") } else { (Method::PUT, "chunk/0", "a") };
    let path = format!("/api/attachments/{}/{action}", session["uploadId"].as_str().unwrap());
    let mut request = device_request(token, method, &path, bytes);
    request.headers_mut().insert("x-atlas-upload-key", session["uploadKey"].as_str().unwrap().parse().unwrap());
    request
}

#[tokio::test]
async fn removal_interrupts_a_desktop_upload_and_an_open_browser_socket() {
    use axum::body::Bytes;
    use futures_util::stream;
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest as _, Message};
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    let cookie = team.open("user_shared", &session).await;
    let token = team.desktop_token().await;
    let mut socket =
        format!("ws://{}/realtime/v1/websocket?vsn=1.0.0", team.gateway.address).into_client_request().unwrap();
    socket.headers_mut().insert(header::HOST, ALPHA.parse().unwrap());
    socket.headers_mut().insert(header::COOKIE, cookie.parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(socket).await.unwrap();

    let ws = team.member_workspace(&token).await;
    let board = team.board(&token, &ws).await;
    let link = team.rpc(&token, "mutation", "boards:uploadUrl", board.clone()).await;
    let spare = team.rpc(&token, "mutation", "boards:uploadUrl", board).await;
    let first = Ok::<_, std::convert::Infallible>(Bytes::from_static(b"first bytes"));
    let body = Body::from_stream(stream::iter([first]).chain(stream::pending()));
    let upload = board_upload(&token, &link, body);
    let transfer = team.gateway.send(upload);
    tokio::pin!(transfer);
    tokio::select! {
        _ = team.uploading.notified() => (),
        _ = &mut transfer => panic!("upload ended before removal"),
    }
    let other = team.h.state.gateway.track_people(&WS.to_string(), 1, vec!["unaffected".into()]);
    let action = json!({"action":"remove","id":id});
    let interrupted = timeout(Duration::from_secs(2), async { tokio::join!(transfer, socket.next()) });
    let (status, result) = tokio::join!(team.change(&owner, action), interrupted);
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(futures_util::FutureExt::now_or_never(other.revoked()).is_none());
    let (response, frame) = result.expect("upload or socket was still open");
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(matches!(frame, None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
    let retry = board_upload(&token, &link, "retry");
    assert_eq!(team.gateway.send(retry).await.status(), StatusCode::UNAUTHORIZED);
    // An unused signed URL can also be presented without a desktop credential.
    let mut request = board_upload(&token, &spare, "file");
    request.headers_mut().remove(header::AUTHORIZATION);
    assert_eq!(team.gateway.send(request).await.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_desktop_guest_can_read_but_cannot_write_or_finish_a_members_upload() {
    use sha2::{Digest as _, Sha256};
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let member = team.desktop_token().await;
    let ws = team.member_workspace(&member).await;
    let create = json!({"workspaceId":ws});
    let doc = team.rpc(&member, "mutation", "docs:create", create.clone()).await;
    assert_eq!(doc["status"], "success");
    let board_args = team.board(&member, &ws).await;
    let control = team.rpc(&member, "mutation", "boards:uploadUrl", board_args.clone()).await;
    assert_eq!(team.gateway.send(board_upload(&member, &control, "file")).await.status(), StatusCode::OK);
    let link = team.rpc(&member, "mutation", "boards:uploadUrl", board_args.clone()).await;
    let start = json!({"docId":doc["value"],"name":"note.txt","contentType":"text/plain",
        "size":1,"sha256":hex::encode(Sha256::digest(b"a"))})
    .to_string();
    let begin = |token: &str| device_request(token, Method::POST, "/api/attachments/start", start.clone());
    let first = team.gateway.send(begin(&member)).await;
    assert_eq!(first.status(), StatusCode::OK);
    let staged = json_body(first).await;
    let empty = json_body(team.gateway.send(begin(&member)).await).await;
    assert_eq!(team.gateway.send(attachment(&member, &staged, false)).await.status(), StatusCode::OK);

    let change = json!({"action":"role","role":"guest","id":id,"projects":[team.launch]});
    assert_eq!(team.change(&owner, change).await, StatusCode::NO_CONTENT);
    assert_eq!(team.gateway.send(begin(&member)).await.status(), StatusCode::UNAUTHORIZED);
    let guest = team.desktop_token().await;
    let mine = team.rpc(&guest, "query", "workspaces:mine", json!({})).await;
    assert_eq!(mine["value"][0]["role"], "guest");
    for (path, args) in [
        ("projects:create", json!({"workspaceId":ws,"name":"Launch"})),
        ("docs:create", create.clone()),
        ("boards:create", create),
        ("boards:uploadUrl", board_args),
    ] {
        let reply = team.rpc(&guest, "mutation", path, args).await;
        assert_eq!(reply["errorData"]["code"], "forbidden", "{path}: {}", reply["errorData"]);
    }
    let invite = json!({"action":"invite","role":"guest","email":"another@example.test"});
    let mut manage = device_request(&guest, Method::POST, people::PATH, invite.to_string());
    manage.headers_mut().insert("x-krnl-people", HeaderValue::from_static("1"));
    for request in [manage, begin(&guest), attachment(&guest, &empty, false), attachment(&guest, &staged, true)] {
        let path = request.uri().path().to_owned();
        assert_eq!(team.gateway.send(request).await.status(), StatusCode::FORBIDDEN, "{path}");
    }
    for (method, route) in [
        (Method::POST, "/api/admin/invites"),
        (Method::DELETE, "/api/admin/invites/inv_0000000000000000"),
        (Method::DELETE, "/api/admin/devices/dev_0000000000000000"),
    ] {
        let request = device_request(&guest, method, route, "{}");
        assert_eq!(team.gateway.send(request).await.status(), StatusCode::NOT_FOUND);
    }
    assert_eq!(team.gateway.send(board_upload(&guest, &link, "file")).await.status(), StatusCode::FORBIDDEN);
    refresh(&team.h.workos, ALICE);
    let boss = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
    let board = team.board(&boss, &ws).await;
    let owner_link = team.rpc(&boss, "mutation", "boards:uploadUrl", board).await;
    assert_eq!(team.gateway.send(board_upload(&guest, &owner_link, "file")).await.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn each_caller_of_a_workspace_has_their_own_form_answers() {
    const KEY: &str = "synthetic-door-key-of-32-characters-or-more";
    let team = Team::start(None).await;
    // Callers come in by the front door, which names each one's address.
    let door = |name: &str| Some(if name.ends_with("KEY") { KEY } else { "token" }.to_owned());
    let door = crate::door::Door::read(door).unwrap().unwrap();
    let entrance = Server::start(door.beside(team.h.app.clone())).await;

    refresh(&team.h.workos, ALICE);
    let owner = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
    let ask = async |kind: &str, path: &str, args: Value| {
        let mut reply = team.rpc(&owner, kind, path, args).await;
        assert_eq!(reply["status"], "success", "{path}: {reply}");
        reply["value"].take()
    };
    let ws = ask("query", "workspaces:mine", json!({})).await[0]["_id"].clone();
    let columns = json!([{"id":"title","name":"Name","type":"title"}]);
    let db = ask("mutation", "databases:create", json!({"workspaceId":ws,"name":"Survey","properties":columns})).await;
    let fields = json!([{"propertyId":"title","label":"Your name","help":"","required":true}]);
    let form = json!({"databaseId":db,"name":"Contact us","fields":fields,"defaults":{},"thankYou":"Thanks"});
    let form = ask("mutation", "databaseForms:save", form).await;
    ask("mutation", "databaseForms:publish", json!({"databaseId":db,"formId":form,"enabled":true})).await;
    let forms = ask("query", "databaseForms:list", json!({"databaseId":db})).await;
    let path = format!("/api/forms/{}", forms[0]["token"].as_str().unwrap());

    let mut taken = Vec::new();
    for caller in ["203.0.113.9", "203.0.113.10"] {
        let mut answers = 0;
        for _ in 0..10 {
            let mut request = bare(Method::POST, &path, None, None, json!({"title":"Ada"}).to_string());
            for (name, value) in [("key", KEY), ("host", ALPHA), ("caller", caller)] {
                request.headers_mut().insert(
                    header::HeaderName::try_from(format!("x-krnl-door-{name}")).unwrap(),
                    value.parse().unwrap(),
                );
            }
            match entrance.send(request).await.status() {
                StatusCode::OK => answers += 1,
                status => assert_eq!(status, StatusCode::TOO_MANY_REQUESTS),
            }
        }
        taken.push(answers);
    }
    assert_eq!(taken, [10, 10], "the answers taken from each caller");
}

#[tokio::test]
async fn invitations_keep_the_customer_reply_address_with_a_custom_sender() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let invite = json!({"action":"invite","email":"Invited@example.test","role":"member"});
    assert_eq!(team.change(&owner, invite).await, StatusCode::NO_CONTENT);
    let sent = team.mail.lock().unwrap();
    assert_eq!(sent.len(), 1);
    let invitation = &sent["invited@example.test"];
    assert_eq!(invitation["from"], "Cloud <notices@example.test>");
    assert_eq!(invitation["reply_to"], "support@krnl.studio");
}

#[tokio::test]
async fn joining_a_team_does_not_count_as_reserving_your_own_workspace() {
    let team = Team::with_admission(None, Admission::Open).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (_, session) = team.join_member(&owner).await;
    let page = team.h.dashboard(&session).await;
    assert!(page.contains(EMAIL) && page.contains("Joined"));
    assert!(page.contains(&format!("/workspaces/{WS}/open")));
    for action in ["status", "manage", "checkout", "billing-portal"] {
        assert!(!page.contains(&format!("/workspaces/{WS}/{action}")));
    }
    assert!(!page.contains("Getting started") && page.contains("Reserve a workspace"));
    assert!(!page.contains("Only the owner can access Team"));
    team.open("user_shared", &session).await;
}

#[tokio::test]
async fn invitees_need_a_verified_matching_email_and_a_current_admission() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    for role in ["member", "guest"] {
        let email = format!("{role}@example.test");
        let user = format!("user_{role}");
        let projects = if role == "guest" { vec![&team.launch] } else { vec![] };
        let invite = json!({"action":"invite","email":email,"role":role,"projects":projects});
        assert_eq!(team.change(&owner, invite).await, StatusCode::NO_CONTENT);
        let link = invite_link(&team.mail.lock().unwrap()[&email]);
        assert_eq!(team.accept(&link, "user_other", true).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(team.accept(&link, &user, false).await.status(), StatusCode::FORBIDDEN);
        let accepted = team.accept(&link, &user, true).await;
        assert_eq!(accepted.status(), StatusCode::SEE_OTHER);
        assert_eq!(accepted.headers()[header::LOCATION], format!("/workspaces/{WS}/open"));
        assert_eq!(team.accept(&link, &user, true).await.status(), StatusCode::FORBIDDEN);
        let cookie = team.open(&user, &issued_cookie(&accepted, SESSION_COOKIE)).await;
        let id: String =
            team.h.conn().query_row("SELECT id FROM cloud_people WHERE email=?", [email], |r| r.get(0)).unwrap();
        let elevate = json!({"action":"role","id":id,"role":"admin"});
        assert_eq!(team.change(&cookie, elevate).await, StatusCode::FORBIDDEN);
        let probe = || {
            Request::builder()
                .method(Method::POST)
                .uri("/api/auth/token")
                .header(header::HOST, ALPHA)
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, TENANT)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap()
        };
        assert_eq!(team.gateway.send(probe()).await.status(), StatusCode::OK);
        if role == "member" {
            assert_eq!(
                team.change(&owner, json!({"action":"invite","email":"full@example.test","role":"member"})).await,
                StatusCode::FORBIDDEN
            );
            let change_role = |role: &str| {
                let projects = if role == "guest" { vec![&team.launch] } else { vec![] };
                json!({"action":"role","id":id,"role":role,"projects":projects})
            };
            assert_eq!(team.change(&owner, change_role("guest")).await, StatusCode::NO_CONTENT);
            assert_eq!(team.gateway.send(probe()).await.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(team.change(&owner, change_role("member")).await, StatusCode::NO_CONTENT);
            assert_eq!(team.gateway.send(probe()).await.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::NO_CONTENT);
        } else {
            team.departed.store(true, Ordering::SeqCst);
            people::reconcile(&team.h.state, id).await.unwrap();
        }
        assert_eq!(team.gateway.send(probe()).await.status(), StatusCode::UNAUTHORIZED);
        assert!(!team
            .h
            .dashboard(&issued_cookie(&accepted, SESSION_COOKIE))
            .await
            .contains(&format!("/workspaces/{WS}/open")));
    }
}

#[tokio::test]
async fn bring_in_requires_new_admissions_and_limits_a_returning_guest_to_chosen_projects() {
    let team = Team::setup(None, Admission::Invite, true).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (status, token) = access_token(&team, &owner).await;
    assert_eq!(status, StatusCode::OK);
    let (_, mine) = bearer_rpc(&team, &token, "query", "workspaces:mine", json!({})).await;
    let args = json!({"workspaceId":mine["value"][0]["_id"]});
    // Settings lists humans without a matching Cloud admission under Without Cloud access.
    let (_, rows) = bearer_rpc(&team, &token, "query", "members:list", args.clone()).await;
    let people = team.gateway.send(bare(Method::GET, people::PATH, None, Some(&owner), "")).await;
    assert_eq!(json_body(people).await["people"], json!([]));
    for (name, role) in [("rae", "guest"), ("shared", "member")] {
        let row = rows["value"].as_array().unwrap().iter().find(|r| r["member"]["name"] == name).unwrap();
        let member = &row["member"]["_id"];
        assert_eq!(row["member"]["role"], role);
        assert_eq!(row["grants"].as_array().unwrap().len(), 1);
        assert!(row["grants"][0]["projectId"].is_null());
        let email = format!("{name}@example.test");
        let mut invite = json!({"action":"invite","email":email,"role":role,"member":member});
        if role == "guest" {
            assert_eq!(team.change(&owner, invite.clone()).await, StatusCode::FORBIDDEN);
            invite["projects"] = json!([team.launch]);
        }
        assert_eq!(team.change(&owner, invite).await, StatusCode::NO_CONTENT);
        let link = invite_link(&team.mail.lock().unwrap()[&email]);
        let user = format!("user_{name}");
        let accepted = team.accept(&link, &user, true).await;
        assert_eq!(accepted.status(), StatusCode::SEE_OTHER);
        let cookie = team.open(&user, &issued_cookie(&accepted, SESSION_COOKIE)).await;
        let (status, token) = access_token(&team, &cookie).await;
        assert_eq!(status, StatusCode::OK);
        let (_, home) = bearer_rpc(&team, &token, "query", "workspaces:get", args.clone()).await;
        let home = &home["value"];
        assert_eq!(&home["me"]["_id"], member);
        assert_eq!(home["me"]["role"], role);
        let projects = home["projects"].as_array().unwrap();
        if role == "guest" {
            assert_eq!(projects.len(), 1);
            assert_eq!(projects[0]["project"]["_id"], team.launch);
            assert_eq!(home["perms"]["docs"], "none");
        } else {
            assert_eq!(projects.len(), 2);
            assert_eq!(home["perms"]["docs"], "edit");
        }
    }
}

#[tokio::test]
async fn the_owner_can_readmit_a_former_guest_on_the_same_member_id() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let invite = json!({"action":"invite","email":"rae@example.test","role":"guest","member":team.former,"projects":[team.research]});
    assert_eq!(team.change(&owner, invite).await, StatusCode::NO_CONTENT);
    let link = invite_link(&team.mail.lock().unwrap()["rae@example.test"]);
    let accepted = team.accept(&link, "user_rae", true).await;
    assert_eq!(accepted.status(), StatusCode::SEE_OTHER);
    team.open("user_rae", &issued_cookie(&accepted, SESSION_COOKIE)).await;
    let id: String = team
        .h
        .conn()
        .query_row("SELECT member FROM cloud_people WHERE role='guest' AND state='active'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(id, team.former);
}

#[tokio::test]
#[ignore = "Run with the verify skill and a built hub/dist-desktop"]
async fn team_browser() {
    let team = Team::with_admission(Some(repository().join("hub/dist-desktop")), Admission::Open).await;
    team.walk("krnl/tools/cloud-people.mjs", &["--dark"]).await;
}

fn bare(method: Method, path: &str, bearer: Option<&str>, cookie: Option<&str>, body: impl Into<Body>) -> Request {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, ALPHA)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(bearer) = bearer {
        request = request.header(header::AUTHORIZATION, format!("Bearer {bearer}"));
    }
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie).header(header::ORIGIN, TENANT);
    }
    request.body(body.into()).unwrap()
}

async fn status_and_text(team: &Team, request: Request) -> (StatusCode, String) {
    use http_body_util::BodyExt as _;
    let response = team.gateway.send(request).await;
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

async fn bearer_rpc(team: &Team, bearer: &str, kind: &str, path: &str, args: Value) -> (StatusCode, Value) {
    let body = json!({"calls":[{"kind":kind,"path":path,"args":args}]}).to_string();
    let (status, text) = status_and_text(team, bare(Method::POST, "/api/rpc", Some(bearer), None, body)).await;
    let value = serde_json::from_str::<Value>(&text).map(|mut v| v["results"][0].take()).unwrap_or(Value::Null);
    (status, value)
}

async fn access_token(team: &Team, cookie: &str) -> (StatusCode, String) {
    let (status, text) = status_and_text(team, bare(Method::POST, "/api/auth/token", None, Some(cookie), "{}")).await;
    let token = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v["accessToken"].as_str().map(str::to_owned))
        .unwrap_or_default();
    (status, token)
}

#[tokio::test]
async fn cloud_profiles_follow_the_person_on_browser_and_desktop() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (_, session) = team.join_member(&owner).await;
    let member = team.open("user_shared", &session).await;
    for (cookie, name) in [(&owner, "alice"), (&member, "shared")] {
        let request = bare(Method::POST, "/api/auth/token", None, Some(cookie), "{}");
        let answer = json_body(team.gateway.send(request).await).await;
        assert_eq!(answer["user"]["firstName"], name);
        assert_eq!(answer["user"]["lastName"], "Example");
        assert!(answer["user"]["email"] == format!("{name}@example.test"));
    }
    // The member has yet to run users:ensure in a browser. Only the
    // desktop bearer can supply the name on this first call.
    let token = team.desktop_token().await;
    let hints = json!({"name":"Forged","email":"forged@example.test"});
    let ensured = team.rpc(&token, "mutation", "users:ensure", hints).await;
    assert_eq!(ensured["status"], "success");
    let me = team.rpc(&token, "query", "users:me", json!({})).await;
    assert_eq!(me["value"]["name"], "shared Example");
    assert!(me["value"]["email"] == EMAIL);
}

#[tokio::test]
async fn the_owner_has_a_name_as_soon_as_they_open_the_workspace() {
    let both = json!({"first_name":"Ada","last_name":"Lovelace"});
    for (says, name) in [
        (both, "Ada Lovelace"),
        (json!({"first_name":null,"last_name":null}), "alice"),
        // An address WorkOS has not verified is not kept, but it still says what to call them.
        (json!({"first_name":null,"last_name":null,"email_verified":false}), "alice"),
    ] {
        for team in [Team::start(None).await, Team::solo().await] {
            // The workspace was made before its owner had ever been in it.
            let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
            let owner = team.open_as(ALICE, &dashboard, &says).await;
            let (_, token) = access_token(&team, &owner).await;
            assert_eq!(bearer_rpc(&team, &token, "mutation", "users:ensure", json!({})).await.1["status"], "success");
            let me = bearer_rpc(&team, &token, "query", "users:me", json!({})).await.1;
            let ws = bearer_rpc(&team, &token, "query", "workspaces:mine", json!({})).await.1["value"][0]["_id"].take();
            let home = bearer_rpc(&team, &token, "query", "workspaces:get", json!({"workspaceId":ws})).await.1;
            assert_eq!([&me["value"]["name"], &home["value"]["me"]["name"]], [name, name], "{says}");
            // What they choose themselves stays, whatever the next sign-in says.
            let renamed = bearer_rpc(&team, &token, "mutation", "users:rename", json!({"name":"Countess"})).await.1;
            assert_eq!(renamed["status"], "success");
            bearer_rpc(&team, &token, "mutation", "users:ensure", json!({})).await;
            let me = bearer_rpc(&team, &token, "query", "users:me", json!({})).await.1;
            assert_eq!(me["value"]["name"], "Countess");
        }
    }
}

#[tokio::test]
async fn an_unverified_refresh_cannot_give_a_desktop_owner_an_email() {
    let team = Team::start(None).await;
    refresh(&team.h.workos, ALICE);
    team.h.workos.refresh_grant.lock().unwrap().as_mut().unwrap().user["email_verified"] = json!(false);
    let token = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
    let hints = json!({"email":"forged@example.test"});
    let ensured = team.rpc(&token, "mutation", "users:ensure", hints).await;
    assert_eq!(ensured["status"], "success");
    let me = team.rpc(&token, "query", "users:me", json!({})).await;
    assert_eq!(me["value"]["name"], "alice Example");
    assert!(me["value"].get("email").is_none());
}

#[tokio::test]
async fn an_api_token_stops_with_demotion_and_removal() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    let cookie = team.open("user_shared", &session).await;
    let (status, member) = access_token(&team, &cookie).await;
    assert_eq!(status, StatusCode::OK);
    assert!(member.starts_with("krnls1."));
    let (status, mine) = bearer_rpc(&team, &member, "query", "workspaces:mine", json!({})).await;
    assert_eq!((status, &mine["value"][0]["role"]), (StatusCode::OK, &json!("member")));

    assert_eq!(
        team.change(&owner, json!({"action":"role","role":"guest","id":id,"projects":[team.launch]})).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(bearer_rpc(&team, &member, "query", "workspaces:mine", json!({})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
    // A malformed or re-cased token id is not a way round the gateway's check.
    let upper = member.replacen(&member[7..71], &member[7..71].to_uppercase(), 1);
    let (status, value) = bearer_rpc(&team, &upper, "query", "workspaces:mine", json!({})).await;
    assert!(status == StatusCode::UNAUTHORIZED || value["status"] != "success");

    let cookie = team.open("user_shared", &session).await;
    let (status, guest) = access_token(&team, &cookie).await;
    assert_eq!(status, StatusCode::OK);
    let (status, mine) = bearer_rpc(&team, &guest, "query", "workspaces:mine", json!({})).await;
    assert_eq!((status, &mine["value"][0]["role"]), (StatusCode::OK, &json!("guest")));

    assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::NO_CONTENT);
    assert_eq!(bearer_rpc(&team, &guest, "query", "workspaces:mine", json!({})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
    // The same cookie and token together, and the cookie on another spelling of the path.
    let both = bare(Method::POST, "/api/auth/token", Some(&guest), Some(&cookie), "{}");
    assert_eq!(team.gateway.send(both).await.status(), StatusCode::UNAUTHORIZED);
    for path in ["/api/auth/token/", "//api/auth/token", "/api/./auth/token", "/api/auth/token?x=1"] {
        let (status, _) = status_and_text(&team, bare(Method::POST, path, None, Some(&cookie), "{}")).await;
        assert!(!status.is_success(), "{path}");
    }
}

#[tokio::test]
async fn realtime_passes_are_short_and_cannot_be_renewed_after_removal() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let token = team.desktop_token().await;
    let (status, text) =
        status_and_text(&team, bare(Method::POST, "/api/realtime-token", Some(&token), None, "{}")).await;
    assert_eq!(status, StatusCode::OK);
    let pass = serde_json::from_str::<Value>(&text).unwrap()["pass"]["token"].as_str().unwrap().to_owned();
    let claims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(pass.split('.').nth(1).unwrap()).unwrap()).unwrap();
    let life = claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap();
    assert!(life <= 90);
    assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::NO_CONTENT);
    let request = bare(Method::POST, "/api/realtime-token", Some(&token), None, "{}");
    assert_eq!(team.gateway.send(request).await.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn pending_removal_blocks_signed_uploads() {
    use crate::providers::secrets::KeyEscrow as _;
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let token = team.desktop_token().await;
    let ws = team.member_workspace(&token).await;
    let board = team.board(&token, &ws).await;
    let spare = team.rpc(&token, "mutation", "boards:uploadUrl", board).await;

    team.escrow.remove(WS).await.unwrap();
    let status = team.change(&owner, json!({"action":"remove","id":id})).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let state: String =
        team.h.conn().query_row("SELECT state FROM cloud_people WHERE id=?", [&id], |r| r.get(0)).unwrap();
    assert_eq!(state, "removing");
    assert_eq!(bearer_rpc(&team, &token, "query", "workspaces:mine", json!({})).await.0, StatusCode::UNAUTHORIZED);

    let mut request = board_upload(&token, &spare, "written after removal");
    request.headers_mut().remove(header::AUTHORIZATION);
    assert_eq!(team.gateway.send(request).await.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn roles_cannot_be_raised_through_the_cores_own_functions() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let member = team.desktop_token().await;
    let ws = team.member_workspace(&member).await;
    let home = team.rpc(&member, "query", "workspaces:get", json!({"workspaceId":ws})).await;
    let me = home["value"]["me"]["_id"].clone();
    let channel = home["value"]["channels"][0]["_id"].clone();
    assert!(me.is_string() && channel.is_string(), "{home}");
    let all = json!({"chat":"edit","issues":"edit","docs":"edit","boards":"edit","agents":"edit"});
    let admin_only = [
        ("members:setRole", json!({"memberId":me,"role":"admin"})),
        ("members:setRole", json!({"memberId":me,"role":"owner"})),
        ("members:setAccess", json!({"memberId":me,"perms":all})),
        ("members:setRoleMany", json!({"workspaceId":ws,"memberIds":[me],"role":"admin"})),
        ("members:leave", json!({"workspaceId":ws})),
        ("rooms:createCode", json!({"workspaceId":ws})),
        ("rooms:enter", json!({"code":"ABCD-EFGH-JKLM"})),
        ("keys:create", json!({"workspaceId":ws,"label":"box"})),
        ("keys:startPairing", json!({"workspaceId":ws,"label":"box"})),
        ("keys:createWorkspaceKey", json!({"workspaceId":ws,"name":"bot","projectIds":[],"level":"write","days":1})),
        ("workspaces:update", json!({"workspaceId":ws,"name":"Renamed"})),
    ];
    for (path, args) in &admin_only {
        let reply = team.rpc(&member, "mutation", path, args.clone()).await;
        assert!(reply["status"] != "success" || reply["value"]["done"] == 0, "member {path}: {reply}");
    }
    let sent = team.rpc(&member, "mutation", "messages:send", json!({"channelId":channel,"body":"hello"})).await;
    assert_eq!(sent["status"], "success", "{sent}");

    assert_eq!(
        team.change(&owner, json!({"action":"role","role":"guest","id":id,"projects":[team.launch]})).await,
        StatusCode::NO_CONTENT
    );
    let guest = team.desktop_token().await;
    let writes = [
        ("messages:send", json!({"channelId":channel,"body":"as a guest"})),
        ("channels:create", json!({"workspaceId":ws,"name":"guests"})),
    ];
    for (path, args) in admin_only.iter().chain(&writes) {
        let reply = team.rpc(&guest, "mutation", path, args.clone()).await;
        assert!(reply["status"] != "success" || reply["value"]["done"] == 0, "guest {path}: {reply}");
    }

    // The owner cannot change a person in the core, around Cloud's seat ledger.
    refresh(&team.h.workos, ALICE);
    let boss = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
    for (path, args) in [
        ("members:setRole", json!({"memberId":me,"role":"member"})),
        ("members:setRole", json!({"memberId":me,"role":"admin"})),
        ("members:setAccess", json!({"memberId":me,"perms":all})),
        ("members:setRoleMany", json!({"workspaceId":ws,"memberIds":[me],"role":"member"})),
        ("members:remove", json!({"memberId":me})),
        ("members:removeMany", json!({"workspaceId":ws,"memberIds":[me]})),
        ("rooms:createCode", json!({"workspaceId":ws})),
    ] {
        let reply = team.rpc(&boss, "mutation", path, args).await;
        // The bulk calls answer with what they skipped: nothing may have been done.
        assert!(reply["status"] != "success" || reply["value"]["done"] == 0, "owner {path}: {reply}");
    }
    let mine = team.rpc(&guest, "query", "workspaces:mine", json!({})).await;
    assert_eq!(mine["value"][0]["role"], "guest");
    let reply =
        team.rpc(&guest, "mutation", "messages:send", json!({"channelId":channel,"body":"still a guest"})).await;
    assert_ne!(reply["status"], "success");
}

#[tokio::test]
async fn the_people_route_needs_a_manager_an_origin_and_its_header() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    let cookie = team.open("user_shared", &session).await;
    let invite = json!({"action":"invite","role":"guest","email":"x@example.test"});
    // No credential, a member's cookie, a member's API token alone.
    for (bearer, cookie) in [(None, None), (None, Some(cookie.as_str()))] {
        let get = bare(Method::GET, people::PATH, bearer, cookie, Body::empty());
        let status = team.gateway.send(get).await.status();
        assert!(status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN);
    }
    let (_, api) = access_token(&team, &cookie).await;
    let get = bare(Method::GET, people::PATH, Some(&api), None, Body::empty());
    assert_eq!(team.gateway.send(get).await.status(), StatusCode::UNAUTHORIZED);
    let (_, token) = access_token(&team, &owner).await;
    let get = bare(Method::GET, people::PATH, Some(&token), None, Body::empty());
    assert_eq!(team.gateway.send(get).await.status(), StatusCode::UNAUTHORIZED);
    refresh(&team.h.workos, ALICE);
    let desktop = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
    let get = bare(Method::GET, people::PATH, Some(&desktop), None, Body::empty());
    assert_eq!(team.gateway.send(get).await.status(), StatusCode::OK);
    // The owner's cookie from another site, from the dashboard, with no header, and as a preflight.
    let post = |origin: Option<&str>, marked: bool| {
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(people::PATH)
            .header(header::HOST, ALPHA)
            .header(header::COOKIE, &owner)
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(origin) = origin {
            request = request.header(header::ORIGIN, origin);
        }
        if marked {
            request = request.header("x-krnl-people", "1");
        }
        request.body(Body::from(invite.to_string())).unwrap()
    };
    for (origin, marked) in [
        (Some("https://evil.example"), true),
        (Some(ORIGIN), true),
        (Some("https://beta.krnlcloud.test"), true),
        (Some("null"), true),
        (Some(TENANT), false),
    ] {
        let status = team.gateway.send(post(origin, marked)).await.status();
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let preflight = Request::builder()
        .method(Method::OPTIONS)
        .uri(people::PATH)
        .header(header::HOST, ALPHA)
        .header(header::ORIGIN, "https://evil.example")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "x-krnl-people,content-type")
        .body(Body::empty())
        .unwrap();
    let response = team.gateway.send(preflight).await;
    assert!(response.headers().get("access-control-allow-origin").is_none());
    assert!(!response.status().is_success());
    assert_eq!(team.mail.lock().unwrap().len(), 1, "only the first invitation was sent");
    // A member cannot remove or demote the owner's other people, or themself.
    for action in [json!({"action":"remove","id":id}), json!({"action":"role","id":id,"role":"admin"}), invite] {
        assert_eq!(team.change(&cookie, action).await, StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn guest_projects_are_required_and_checked_before_sending_or_demoting() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    for projects in [json!([]), json!(["missing"]), json!([team.launch, team.former])] {
        let action = json!({"action":"invite","email":EMAIL,"role":"guest","projects":projects});
        assert_eq!(team.change(&owner, action).await, StatusCode::FORBIDDEN);
    }
    let wrong = json!({"action":"invite","email":"rae@example.test","role":"guest","projects":[team.launch],"member":team.former});
    assert_eq!(team.change(&owner, wrong).await, StatusCode::FORBIDDEN);
    assert!(team.mail.lock().unwrap().is_empty());
    let (id, _) = team.join_member(&owner).await;
    let action = json!({"action":"role","id":id,"role":"guest"});
    assert_eq!(team.change(&owner, action).await, StatusCode::FORBIDDEN);
    team.member_workspace(&team.desktop_token().await).await;
}

#[tokio::test]
async fn narrowing_projects_closes_live_access_and_invalidates_the_old_pass() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest as _, Message};
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    let token = team.desktop_token().await;
    let ws = team.member_workspace(&token).await;
    let args = json!({"workspaceId":ws});
    let home = team.rpc(&token, "query", "workspaces:get", args.clone()).await;
    let user = home["value"]["me"]["userId"].as_str().unwrap();
    let team_ref = &team;
    let stale = team.realtime_pass(&token).await;
    // Cloud changes a guest's projects only for a core from before levels. A newer one is asked itself.
    team.old_core.store(true, Ordering::SeqCst);
    let role = |projects: Value| json!({"action":"role","role":"guest","id":id,"projects":projects});
    assert_eq!(team.change(&owner, role(json!([team.launch, team.research]))).await, StatusCode::NO_CONTENT);
    let cookie = team.open("user_shared", &session).await;
    let guest = team.desktop_token().await;
    let current = team.realtime_pass(&guest).await;
    let home = team.rpc(&guest, "query", "workspaces:get", args.clone()).await;
    assert_eq!(home["value"]["projects"].as_array().unwrap().len(), 2);
    assert_eq!(home["value"]["perms"]["docs"], "none");
    assert_eq!(team.rpc(&guest, "query", "presence:room", json!({"roomId":ws})).await["value"], Value::Null);
    // A socket without a cookie must also stop. Exercise both routes.
    let cookie_ref = &cookie;
    let open = |authenticated: bool| async move {
        let mut req =
            format!("ws://{}/realtime/v1/websocket?vsn=1.0.0", team_ref.gateway.address).into_client_request().unwrap();
        req.headers_mut().insert(header::HOST, ALPHA.parse().unwrap());
        if authenticated {
            req.headers_mut().insert(header::COOKIE, cookie_ref.parse().unwrap());
        }
        tokio_tungstenite::connect_async(req).await.unwrap().0
    };
    let browser = open(true).await;
    let mut socket = open(false).await;
    let join = |home: String, token: &Value| {
        Message::Text(
            json!({
                "topic":format!("realtime:atlas-{home}-test"),"event":"phx_join","ref":"1",
                "payload":{"access_token":token,"config":{"private":true}}
            })
            .to_string()
            .into(),
        )
    };
    for (home, token, expected) in [
        (format!("w{}", ws.as_str().unwrap()), &stale, "error"),
        (format!("w{}", ws.as_str().unwrap()), &current, "error"),
        (format!("p{}", ws.as_str().unwrap()), &current, "error"),
        ("g".into(), &current, "error"),
        (format!("u{user}"), &current, "ok"),
    ] {
        socket.send(join(home.clone(), token)).await.unwrap();
        let reply = socket.next().await.unwrap().unwrap();
        let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
        assert_eq!(reply["payload"]["status"], expected, "topic home {home}");
    }
    assert_eq!(team.change(&owner, role(json!([team.launch]))).await, StatusCode::NO_CONTENT);
    for mut stream in [browser, socket] {
        let closed = timeout(Duration::from_secs(2), stream.next()).await.unwrap();
        assert!(matches!(closed, None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
    }
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
    let mut retry = open(false).await;
    retry.send(join(format!("u{user}"), &current)).await.unwrap();
    let reply = retry.next().await.unwrap().unwrap();
    let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
    assert_eq!(reply["payload"]["status"], "error");
    // Simulate a lost reply after the core committed. The control plane still
    // has the pending selection and must acknowledge the same revision.
    let pending = json!([team.launch]).to_string();
    let sql = "UPDATE cloud_people SET state='applying',projects=? WHERE id=? AND projects='[]'";
    assert_eq!(team.h.conn().execute(sql, [&pending, &id]).unwrap(), 1);
    people::reconcile(&team.h.state, id.clone()).await.unwrap();
    people::reconcile(&team.h.state, id.clone()).await.unwrap();
    let saved: String =
        team.h.conn().query_row("SELECT projects FROM cloud_people WHERE id=?", [&id], |r| r.get(0)).unwrap();
    assert_eq!(saved, "[]");
    let guest = team.desktop_token().await;
    let home = team.rpc(&guest, "query", "workspaces:get", args.clone()).await;
    assert_eq!(home["value"]["projects"].as_array().unwrap().len(), 1);
    assert_eq!(home["value"]["projects"][0]["project"]["_id"], team.launch);
    assert!(!home.to_string().contains(&team.research));
    for path in ["exports:personalPlan", "history:projects"] {
        assert_eq!(team.rpc(&guest, "query", path, json!({})).await["errorData"]["code"], "forbidden");
    }
    refresh(&team.h.workos, ALICE);
    let boss = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
    let archived =
        team.rpc(&boss, "mutation", "projects:update", json!({"projectId":team.launch,"status":"archived"})).await;
    assert_eq!(archived["status"], "success");
    let home = team.rpc(&guest, "query", "workspaces:get", args).await;
    assert_eq!(home["value"]["projects"], json!([]));
    assert_eq!(home["value"]["channels"], json!([]));
    assert_eq!(team.change(&owner, role(json!([team.launch]))).await, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn pending_removal_blocks_signed_downloads() {
    signed_download(false).await;
}

#[tokio::test]
async fn a_signed_download_follows_the_guests_current_projects() {
    signed_download(true).await;
}

async fn signed_download(narrow: bool) {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let token = team.desktop_token().await;
    let ws = team.member_workspace(&token).await;
    let result = team.rpc(&token, "mutation", "boards:create", json!({"workspaceId":ws,"projectId":team.launch})).await;
    let board = json!({"boardId":result["value"]});
    let link = team.rpc(&token, "mutation", "boards:uploadUrl", board.clone()).await;
    let url = Url::parse(link["value"].as_str().unwrap()).unwrap();
    let upload = Request::builder()
        .method(Method::POST)
        .uri(&url[url::Position::BeforePath..])
        .header(header::HOST, ALPHA)
        .header(header::CONTENT_TYPE, "image/png")
        .body(Body::from("not really a picture"))
        .unwrap();
    let (status, text) = status_and_text(&team, upload).await;
    assert_eq!(status, StatusCode::OK);
    let storage = serde_json::from_str::<Value>(&text).unwrap()["storageId"].clone();
    let name = format!("{}.png", "ab".repeat(16));
    let args = json!({"boardId":board["boardId"],"name":name,"storageId":storage});
    let added = team.rpc(&token, "mutation", "boards:addMedia", args).await;
    assert_eq!(added["status"], "success");
    let file = Url::parse(added["value"].as_str().unwrap()).unwrap();
    let fetch = || {
        Request::builder()
            .uri(&file[url::Position::BeforePath..])
            .header(header::HOST, ALPHA)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(team.gateway.send(fetch()).await.status(), StatusCode::OK);
    if narrow {
        team.old_core.store(true, Ordering::SeqCst);
        for (project, status) in [(&team.launch, StatusCode::OK), (&team.research, StatusCode::FORBIDDEN)] {
            let action = json!({"action":"role","role":"guest","projects":[project],"id":id});
            assert_eq!(team.change(&owner, action).await, StatusCode::NO_CONTENT);
            assert_eq!(team.gateway.send(fetch()).await.status(), status);
        }
        let guest = team.desktop_token().await;
        assert_eq!(team.rpc(&guest, "query", "boards:media", board.clone()).await["value"], json!({}));
        refresh(&team.h.workos, ALICE);
        let boss = device_tests::team_token(&team.h, team.gateway.address, ALICE, &WS.to_string()).await;
        let links = team.rpc(&boss, "query", "boards:media", board).await;
        let url = Url::parse(links["value"][&name].as_str().unwrap()).unwrap();
        let path = &url[url::Position::BeforePath..];
        assert_eq!(team.gateway.send(device_request(&boss, Method::GET, path, "")).await.status(), StatusCode::OK);
        assert_eq!(
            team.gateway.send(device_request(&guest, Method::GET, path, "")).await.status(),
            StatusCode::FORBIDDEN
        );
        return;
    }
    use crate::providers::secrets::KeyEscrow as _;
    team.escrow.remove(WS).await.unwrap();
    assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::ACCEPTED);
    assert_eq!(team.gateway.send(fetch()).await.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn an_admins_device_key_through_demotion_and_removal() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let role = |role: &str| {
        let projects = if role == "guest" { vec![&team.launch] } else { vec![] };
        json!({"action":"role","role":role,"id":id,"projects":projects})
    };
    assert_eq!(team.change(&owner, role("admin")).await, StatusCode::NO_CONTENT);
    let admin = team.desktop_token().await;
    let mine = team.rpc(&admin, "query", "workspaces:mine", json!({})).await;
    assert_eq!(mine["value"][0]["role"], "admin");
    let ws = mine["value"][0]["_id"].clone();
    let key = team.rpc(&admin, "mutation", "keys:create", json!({"workspaceId":ws,"label":"box"})).await;
    assert_eq!(key["status"], "success");
    let key = key["value"]["key"].as_str().unwrap().to_owned();
    let post = || {
        let body = json!({"agent":"codex@box","action":"post","args":{"channel":"general","text":"hello"}});
        bare(Method::POST, "/api/agent", Some(&key), None, body.to_string())
    };
    assert_eq!(team.gateway.send(post()).await.status(), StatusCode::OK);
    assert_eq!(team.change(&owner, role("member")).await, StatusCode::NO_CONTENT);
    let as_member = team.gateway.send(post()).await.status();
    assert!(!as_member.is_success());
    let member = team.desktop_token().await;
    let again = team.rpc(&member, "mutation", "keys:create", json!({"workspaceId":ws,"label":"two"})).await;
    assert_eq!(again["errorData"]["code"], "forbidden");
    assert_eq!(team.change(&owner, role("guest")).await, StatusCode::NO_CONTENT);
    let (as_guest, _) = status_and_text(&team, post()).await;
    assert_ne!(as_guest, StatusCode::OK);
    assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::NO_CONTENT);
    assert_ne!(team.gateway.send(post()).await.status(), StatusCode::OK);
}

#[tokio::test]
async fn every_team_role_is_refused_workspace_creation_and_import() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    for role in ["owner", "member", "guest"] {
        if role == "guest" {
            assert_eq!(
                team.change(&owner, json!({"action":"role","role":role,"id":id,"projects":[team.launch]})).await,
                StatusCode::NO_CONTENT
            );
        }
        let cookie = if role == "owner" { owner.clone() } else { team.open("user_shared", &session).await };
        let (status, token) = access_token(&team, &cookie).await;
        assert_eq!(status, StatusCode::OK);
        let mine = team.rpc(&token, "query", "workspaces:mine", json!({})).await;
        assert_eq!(mine["value"][0]["role"], role);
        let reply = team.rpc(&token, "mutation", "workspaces:create", json!({"name":"Second"})).await;
        assert_eq!(reply["errorData"]["code"], "forbidden");
        let req = bare(Method::POST, "/api/workspace-import", Some(&token), None, Body::empty());
        assert_eq!(team.gateway.send(req).await.status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn rejected_sign_out_keeps_the_gateway_session() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (_, session) = team.join_member(&owner).await;
    let cookie = team.open("user_shared", &session).await;
    for session in [&cookie, &owner] {
        let sign_out = || bare(Method::POST, "/api/auth/signout", None, Some(session), "{}");
        let mut req = sign_out();
        req.headers_mut().insert(header::ORIGIN, HeaderValue::from_static("https://other.example.test"));
        req.headers_mut().insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
        assert_eq!(team.gateway.send(req).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(access_token(&team, session).await.0, StatusCode::OK);
        assert_eq!(team.gateway.send(sign_out()).await.status(), StatusCode::OK);
        assert_eq!(access_token(&team, session).await.0, StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn membership_loss_requires_confirmation_in_the_bound_organisation() {
    const AT: i64 = 1_900_000_000;
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, _) = team.join_member(&owner).await;
    let account: String =
        team.h.conn().query_row("SELECT account FROM cloud_people WHERE id=?", [&id], |r| r.get(0)).unwrap();
    let check = |at| people::reconcile_with_clock(&team.h.state, id.clone(), move || at);
    let admitted = |at| people::revision(&team.h.conn(), &WS.to_string(), &account, at).unwrap();
    let count = || {
        team.h.conn().query_row("SELECT count(*) FROM cloud_people WHERE id=?", [&id], |r| r.get::<_, i64>(0)).unwrap()
    };
    check(AT).await.unwrap();
    let original = admitted(AT).unwrap();
    let gateway = &team.h.state.gateway;
    let ws = WS.to_string();
    let other = gateway.track_people(&ws, 1, vec!["unaffected".into()]);
    let stream = gateway.track_people(&ws, 1, vec![account.clone()]);
    team.outage.store(true, Ordering::SeqCst);
    assert!(check(AT + 30).await.is_err());
    assert_eq!(admitted(AT + 89), Some(original));
    assert_eq!(admitted(AT + 90), None);
    assert_eq!(count(), 1);
    team.outage.store(false, Ordering::SeqCst);
    check(AT + 91).await.unwrap();
    team.departed.store(true, Ordering::SeqCst);
    check(AT + 92).await.unwrap();
    assert_eq!(admitted(AT + 92), None);
    assert!(futures_util::FutureExt::now_or_never(stream.revoked()).is_some());
    assert!(futures_util::FutureExt::now_or_never(other.revoked()).is_none());
    assert_eq!(count(), 1);
    team.departed.store(false, Ordering::SeqCst);
    check(AT + 93).await.unwrap();
    assert_ne!(admitted(AT + 93).unwrap(), original);
    team.departed.store(true, Ordering::SeqCst);
    check(AT + 100).await.unwrap();
    check(AT + 999).await.unwrap();
    assert_eq!(count(), 1);
    team.org_missing.store(true, Ordering::SeqCst);
    assert!(check(AT + 1000).await.is_err());
    assert_eq!(count(), 1);
    team.org_missing.store(false, Ordering::SeqCst);
    check(AT + 1001).await.unwrap();
    assert_eq!(count(), 0);
    assert!(futures_util::FutureExt::now_or_never(other.revoked()).is_none());
}

#[tokio::test]
async fn leaving_is_self_only_and_ends_sessions_keys_and_admission() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    assert_eq!(team.change(&owner, json!({"action":"role","id":id,"role":"admin"})).await, StatusCode::NO_CONTENT);
    let cookie = team.open("user_shared", &session).await;
    let (_, browser) = access_token(&team, &cookie).await;
    let token = team.desktop_token().await;
    let (_, owner_token) = access_token(&team, &owner).await;
    let member_pass = team.realtime_pass(&token).await;
    let owner_pass = team.realtime_pass(&owner_token).await;
    let broadcast =
        |pass: &Value| bare(Method::POST, "/realtime/v1/api/broadcast", pass.as_str(), None, r#"{"messages":[]}"#);
    assert_eq!(team.gateway.send(broadcast(&member_pass)).await.status(), StatusCode::ACCEPTED);
    let mine = team.rpc(&token, "query", "workspaces:mine", json!({})).await;
    let ws = &mine["value"][0]["_id"];
    let key = team.rpc(&token, "mutation", "keys:create", json!({"workspaceId":ws,"label":"box"})).await;
    let post = || {
        bare(
            Method::POST,
            "/api/agent",
            Some(key["value"]["key"].as_str().unwrap()),
            None,
            json!({"agent":"codex@box","action":"post","args":{"channel":"general","text":"hello"}}).to_string(),
        )
    };
    assert_eq!(team.gateway.send(post()).await.status(), StatusCode::OK);
    for action in [json!({"action":"leave"}), json!({"action":"delete","confirm":"alice@example.test"})] {
        assert_eq!(team.change(&owner, action.clone()).await, StatusCode::FORBIDDEN);
        let mut forged = action;
        forged["id"] = json!(team.former);
        assert_eq!(team.change(&cookie, forged).await, StatusCode::BAD_REQUEST);
    }
    assert_eq!(team.change(&cookie, json!({"action":"leave"})).await, StatusCode::OK);
    assert_eq!(team.gateway.send(broadcast(&member_pass)).await.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(team.gateway.send(broadcast(&owner_pass)).await.status(), StatusCode::ACCEPTED);
    assert_eq!(team.change(&cookie, json!({"action":"leave"})).await, StatusCode::UNAUTHORIZED);
    assert!(people::reconcile(&team.h.state, id).await.is_err());
    assert_ne!(team.gateway.send(post()).await.status(), StatusCode::OK);
    for revoked in [browser, token] {
        assert_eq!(
            bearer_rpc(&team, &revoked, "query", "workspaces:mine", json!({})).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
    assert!(!team.h.dashboard(&session).await.contains(&format!("/workspaces/{WS}/open")));
    assert_eq!(access_token(&team, &owner).await.0, StatusCode::OK);
    team.h.conn().execute("UPDATE cloud_invitation_sends SET sent_at=0", []).unwrap();
    let (_, again) = team.join_member(&owner).await;
    team.open("user_shared", &again).await;
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn cancellation_and_expiry_follow_the_admission_even_after_removal() {
    for removed in [false, true] {
        let team = Team::start(None).await;
        let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
        let owner = team.open(ALICE, &dashboard).await;
        let (id, session) = team.join_member(&owner).await;
        let cookie = team.open("user_shared", &session).await;
        let (_, token) = access_token(&team, &cookie).await;
        let delete = json!({"action":"delete","confirm":EMAIL});
        assert_eq!(
            team.change(&cookie, json!({"action":"delete","confirm":"alice@example.test"})).await,
            StatusCode::FORBIDDEN
        );
        let signed_in = now();
        assert_eq!(team.proof(Some(&cookie), None, "user_shared", signed_in).await, StatusCode::OK);
        assert_eq!(team.change(&cookie, delete.clone()).await, StatusCode::NO_CONTENT);
        let me = team.rpc(&token, "query", "users:me", json!({})).await;
        assert_eq!(me["value"]["deletion"]["cloud"], true);
        for (kind, path) in [("query", "workspaces:mine"), ("mutation", "accountDeletion:cancel")] {
            assert_eq!(team.rpc(&token, kind, path, json!({})).await["errorData"]["code"], "forbidden");
        }
        let cookie = team.open("user_shared", &session).await;
        assert_eq!(team.change(&cookie, json!({"action":"cancel"})).await, StatusCode::NO_CONTENT);
        assert_eq!(team.rpc(&token, "query", "workspaces:mine", json!({})).await["value"][0]["role"], "member");
        assert_eq!(team.proof(Some(&cookie), None, "user_shared", signed_in).await, StatusCode::OK);
        assert_eq!(team.change(&cookie, delete).await, StatusCode::NO_CONTENT);
        let at: i64 =
            team.h.conn().query_row("SELECT deletion_at FROM cloud_people WHERE id=?", [&id], |r| r.get(0)).unwrap();
        if removed {
            assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::NO_CONTENT);
            assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
        }
        people::reconcile_with_clock(&team.h.state, id.clone(), || at - 1).await.unwrap();
        team.lose_reply.store(true, Ordering::SeqCst);
        assert!(people::reconcile_with_clock(&team.h.state, id.clone(), || at).await.is_err());
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
        people::reconcile_with_clock(&team.h.state, id.clone(), || at).await.unwrap();
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
        assert!(!team.h.dashboard(&session).await.contains(&format!("/workspaces/{WS}/open")));
        assert_eq!(
            team.h
                .conn()
                .query_row("SELECT count(*) FROM cloud_people WHERE id=?", [id], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(access_token(&team, &owner).await.0, StatusCode::OK);
    }
}

#[tokio::test]
async fn dashboard_cancellation_after_removal_keeps_the_account_without_readmission() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    let cookie = team.open("user_shared", &session).await;
    assert_eq!(team.proof(Some(&cookie), None, "user_shared", now()).await, StatusCode::OK);
    assert_eq!(team.change(&cookie, json!({"action":"delete","confirm":EMAIL})).await, StatusCode::NO_CONTENT);
    let deadline: i64 =
        team.h.conn().query_row("SELECT deletion_at FROM cloud_people WHERE id=?", [&id], |r| r.get(0)).unwrap();
    assert_eq!(team.change(&owner, json!({"action":"remove","id":id})).await, StatusCode::NO_CONTENT);
    let page = team.h.dashboard(&session).await;
    assert!(page.contains("Keeping it will not restore workspace access"));
    let owner_page = team.h.dashboard(&dashboard).await;
    let request = |session, token| {
        form_request(
            "/keep-account",
            session,
            ORIGIN,
            Some(token),
            &[("admission", &id), ("deadline", &deadline.to_string())],
        )
    };
    assert_eq!(team.h.request(request(&dashboard, csrf(&owner_page))).await.status(), StatusCode::CONFLICT);
    assert_eq!(team.h.request(request(&session, csrf(&page))).await.status(), StatusCode::SEE_OTHER);
    assert_eq!(team.h.request(request(&session, csrf(&page))).await.status(), StatusCode::CONFLICT);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
    assert!(!team.h.dashboard(&session).await.contains(&format!("/workspaces/{WS}/open")));
    assert!(people::reconcile_with_clock(&team.h.state, id, || deadline).await.is_err());
}

#[tokio::test]
async fn leave_blocks_unattributed_keys_while_the_core_write_is_pending() {
    use crate::providers::secrets::KeyEscrow as _;
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (id, session) = team.join_member(&owner).await;
    let cookie = team.open("user_shared", &session).await;
    let saved = team.escrow.load(WS).await.unwrap().unwrap();
    team.escrow.remove(WS).await.unwrap();
    assert_eq!(team.change(&cookie, json!({"action":"leave"})).await, StatusCode::OK);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
    let post = || bare(Method::POST, "/api/agent", None, None, "{}");
    assert_eq!(team.gateway.send(post()).await.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(access_token(&team, &owner).await.0, StatusCode::OK);
    team.escrow.load_or_store(WS, saved).await.unwrap();
    team.lose_reply.store(true, Ordering::SeqCst);
    assert!(people::reconcile(&team.h.state, id.clone()).await.is_err());
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
    people::reconcile(&team.h.state, id).await.unwrap();
    assert_ne!(team.gateway.send(post()).await.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn deletion_needs_a_fresh_sign_in_for_the_same_person_and_the_same_window_or_grant() {
    let team = Team::start(None).await;
    let dashboard = team.h.signin_as(ALICE, profile(ALICE)).await;
    let owner = team.open(ALICE, &dashboard).await;
    let (_, session) = team.join_member(&owner).await;
    let a = team.open("user_shared", &session).await;
    let b = team.open("user_shared", &session).await;
    let device = team.desktop_token().await;
    let at = now();
    let delete = json!({"action":"delete","confirm":EMAIL});
    assert_eq!(team.proof(Some(&a), None, ALICE, at).await, StatusCode::FORBIDDEN);
    assert_eq!(team.proof(Some(&a), None, "user_shared", at - 601).await, StatusCode::UNAUTHORIZED);
    assert_eq!(team.proof(Some(&a), None, "user_shared", at).await, StatusCode::OK);
    assert_eq!(team.change(&b, delete.clone()).await, StatusCode::FORBIDDEN);
    assert_eq!(team.proof(None, Some(&device), "user_shared", at).await, StatusCode::OK);
    let submit = || {
        let mut request = device_request(&device, Method::POST, people::PATH, delete.to_string());
        request.headers_mut().insert("x-krnl-people", HeaderValue::from_static("1"));
        request
    };
    assert_eq!(team.gateway.send(submit()).await.status(), StatusCode::NO_CONTENT);
    assert_eq!(team.change(&b, json!({"action":"cancel"})).await, StatusCode::NO_CONTENT);
    assert_eq!(team.gateway.send(submit()).await.status(), StatusCode::FORBIDDEN);
    assert_eq!(team.change(&a, delete).await, StatusCode::FORBIDDEN);
}
