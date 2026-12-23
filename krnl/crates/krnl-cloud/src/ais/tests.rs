//! One control plane in front of three real cores. Alice owns her Personal space, is a member of Bob's Studio, and
//! is a guest in one project of his other workspace, Client. Everything goes through the front door, as it would.
use super::gateway_tests::{json_post, Server, ALICE};
use super::*;
use crate::ais::settle_now;
use crate::providers::secrets::WorkspaceSecrets;
use crate::providers::tests::{Escrow, ProvisioningCloud};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::FutureExt as _;
use krnl_api::hosted::provisioning::{
    bind_workspace, bootstrap_for_test, PersonChange, WorkspaceBootstrap, CALL_PATH, STATEMENT,
};
use krnl_api::remote_auth::{RemoteAuth, WorkosConfig};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::sync::atomic::AtomicBool;
use std::time::Instant;
use tokio::sync::Notify;
use tokio::time::timeout;

#[path = "tests/doors.rs"]
mod doors;
#[path = "tests/pages.rs"]
mod pages;
#[path = "tests/sign_in.rs"]
mod sign_in;

const BOB: &str = "user_bob";
const CLAUDE: &str = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER: &str = "a-verifier-that-is-long-enough-for-the-rules-0123456789";
const HOME: Uuid = Uuid::from_u128(1);
const STUDIO: Uuid = Uuid::from_u128(2);
const CLIENT_SPACE: Uuid = Uuid::from_u128(3);

/// What passed between the control plane and one core, and a way to hold a call there.
#[derive(Default)]
struct Tap {
    asked: Mutex<Vec<(String, String, String)>>,
    hold: AtomicBool,
    arrived: Notify,
    /// Answers as a core from before spaces does.
    old: AtomicBool,
    /// How long the core itself has taken.
    spent: Mutex<Duration>,
}

struct Place {
    id: Uuid,
    host: String,
    launch: String,
    research: String,
    app: Arc<krnl_api::App>,
    core: Server,
    admin: String,
    tap: Arc<Tap>,
}

struct Spaces {
    h: Harness,
    gateway: Server,
    home: Place,
    studio: Place,
    client: Place,
    _jwks: Server,
}

/// An AI that has signed in.
#[derive(Clone)]
struct Ai {
    client: String,
    access: String,
    refresh: String,
}

fn person(user: &str) -> Value {
    let name = user.trim_start_matches("user_");
    json!({ "id": user, "email": format!("{name}@example.test"), "email_verified": true })
}

impl Spaces {
    async fn start() -> Self {
        let mut h = Harness::new();
        h.app = Router::new();
        let escrow = Arc::new(Escrow::default());
        let worker = provisioning::tests::Fixture::worker(&ProvisioningCloud::new(), &escrow, false, None);
        Arc::get_mut(&mut h.state).unwrap().provisioning = Some(Arc::new(worker));
        h.app = dashboard_router(h.state.clone());
        let keys = h.workos.jwks();
        let jwks = Server::start(Router::new().route("/jwks", get(move || async move { keys }))).await;
        for user in [ALICE, BOB] {
            let email = format!("{}@example.test", user.trim_start_matches("user_"));
            db::ensure_account(&h.conn(), user, Some(&email), AUTH_TIME).unwrap();
        }
        let gateway = Server::start(h.app.clone()).await;
        let home = Place::new(&h, &jwks, &escrow, HOME, "alice", "Alice's own", ALICE, None).await;
        let studio = Place::new(&h, &jwks, &escrow, STUDIO, "studio", "Studio", BOB, Some("org_studio")).await;
        let client = Place::new(&h, &jwks, &escrow, CLIENT_SPACE, "client", "Client", BOB, None).await;
        let spaces = Self { h, gateway, home, studio, client, _jwks: jwks };
        spaces.let_in(&spaces.studio, "member", vec![]).await;
        spaces.let_in(&spaces.client, "guest", vec![spaces.client.launch.clone()]).await;
        spaces
    }

    fn account(&self, user: &str) -> String {
        self.h.conn().query_row("SELECT id FROM accounts WHERE workos_subject = ?1", [user], |r| r.get(0)).unwrap()
    }

    fn sql(&self, sql: &str) {
        self.h.conn().execute_batch(sql).unwrap();
    }

    fn one<T: krnl_store::rusqlite::types::FromSql>(&self, sql: &str) -> T {
        self.h.conn().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// Alice is let in: the core knows her, and so does the control plane.
    async fn let_in(&self, place: &Place, role: &str, projects: Vec<String>) {
        let change = PersonChange {
            account: None,
            workspace: place.id,
            organisation: (role != "guest").then(|| "org_studio".to_owned()),
            levels: projects.iter().map(|p| (p.clone(), krnl_api::hosted::provisioning::ShareLevel::Edit)).collect(),
            subject: ALICE.into(),
            email: "alice@example.test".into(),
            member: None,
            projects,
            role: Some(role.into()),
            revision: 1,
        };
        provisioning::core::change_person(place.core.address, &place.admin, change).await.unwrap();
        self.h
            .conn()
            .execute(
                "INSERT INTO cloud_people (id, workspace, email, role, account, expires, state, revision, confirmed_until)
                 VALUES (?1, ?2, 'alice@example.test', ?3, ?4, 0, 'active', 1, ?5)",
                params![format!("p-{role}"), place.id.to_string(), role, self.account(ALICE), ACCESS_UNTIL],
            )
            .unwrap();
    }

    /// `user` is signed in to one workspace's app, as the core and `cloud_browsers` know after a handoff.
    fn app_cookie(&self, user: &str, place: &Place) -> String {
        let session = random_token();
        let digest: [u8; 32] = Sha256::digest(&session).into();
        let owner: String = self
            .h
            .conn()
            .query_row("SELECT owner_id FROM workspaces WHERE id = ?1", [place.id.to_string()], |r| r.get(0))
            .unwrap();
        let account = self.account(user);
        let revision = i64::from(owner != account);
        let row = params![digest, place.id.to_string(), account, revision, ACCESS_UNTIL];
        self.h
            .conn()
            .execute(
                "INSERT INTO cloud_browsers(digest,workspace,account,revision,expires) VALUES (?1, ?2, ?3, ?4, ?5)",
                row,
            )
            .unwrap();
        format!("__Host-krnl_session={session}")
    }

    async fn send(&self, request: Request) -> (StatusCode, HeaderMap, String) {
        let reply = self.gateway.send(request).await;
        let (parts, body) = reply.into_parts();
        let body = http_body_util::BodyExt::collect(body).await.map(|b| b.to_bytes().to_vec()).unwrap_or_default();
        (parts.status, parts.headers, String::from_utf8(body).unwrap())
    }

    /// GET or POST one of the app's paths at a workspace's address.
    async fn app(&self, place: &Place, cookie: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = match body {
            Some(body) => json_post(&place.host, path, &format!("https://{}", place.host), body),
            None => Request::builder().uri(path).header(header::HOST, &place.host).body(Body::empty()).unwrap(),
        };
        request.headers_mut().insert(header::COOKIE, cookie.parse().unwrap());
        let (status, _, body) = self.send(request).await;
        (status, serde_json::from_str(&body).unwrap_or_default())
    }

    async fn register(&self, host: &str, name: &str, redirect: &str) -> String {
        let body = json!({ "client_name": name, "redirect_uris": [redirect] });
        let mut request = json_post(host, "/api/mcp/register", "https://unused.test", body);
        request.headers_mut().remove(header::ORIGIN);
        let (status, _, body) = self.send(request).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        serde_json::from_str::<Value>(&body).unwrap()["client_id"].as_str().unwrap().to_owned()
    }

    fn query(&self, client: &str, scope: &str) -> String {
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER));
        let resource = format!("{ORIGIN}/api/mcp");
        url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("client_id", client),
                ("redirect_uri", CLAUDE),
                ("resource", &resource),
                ("code_challenge", &challenge),
                ("code_challenge_method", "S256"),
                ("response_type", "code"),
                ("scope", scope),
                ("state", "kept & sent <back>"),
            ])
            .finish()
    }

    async fn token(&self, host: &str, form: &[(&str, &str)]) -> (StatusCode, Value) {
        let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form).finish();
        let request = Request::post("/api/mcp/token")
            .header(header::HOST, host)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::from(body))
            .unwrap();
        let (status, _, body) = self.send(request).await;
        (status, serde_json::from_str(&body).unwrap_or_default())
    }

    async fn trade(&self, client: &str, code: &str) -> (StatusCode, Value) {
        let form = [
            ("grant_type", "authorization_code"),
            ("client_id", client),
            ("code", code),
            ("redirect_uri", CLAUDE),
            ("code_verifier", VERIFIER),
        ];
        self.token(HOST, &form).await
    }

    async fn refresh(&self, host: &str, ai: &Ai) -> (StatusCode, Value) {
        let form = [("grant_type", "refresh_token"), ("client_id", &*ai.client), ("refresh_token", &*ai.refresh)];
        self.token(host, &form).await
    }

    /// The page, then a press of one of its buttons. What the AI's app is sent back with.
    async fn review(&self, cookie: &str, query: &str, decision: &str) -> HashMap<String, String> {
        let (status, _, html) = self.send(get_request(&format!("/connect/mcp?{query}"), Some(cookie))).await;
        assert_eq!(status, StatusCode::OK, "{html}");
        let mut fields: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        fields.push(("decision".into(), decision.into()));
        let fields: Vec<(&str, &str)> = fields.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let request = form_request("/connect/mcp", cookie, ORIGIN, Some(csrf(&html)), &fields);
        let mut reply = self.h.request(request).await;
        let url = provider_url(&mut reply, "Go back to your AI").await;
        assert!(url.as_str().starts_with(CLAUDE), "{url}");
        url.query_pairs().into_owned().collect()
    }

    /// The page for `grant` of `place` as `cookie` sees it, then a press of its button.
    async fn widen(&self, cookie: &str, place: &Place, grant: &str) -> (StatusCode, String) {
        let id = place.id.to_string();
        let path = format!("/connect/mcp?space={id}&connection={grant}");
        let (status, _, html) = self.send(get_request(&path, Some(cookie))).await;
        if !html.contains("<form") {
            return (status, html);
        }
        let fields = [("space", &*id), ("connection", grant), ("decision", "all")];
        let request = form_request("/connect/mcp", cookie, ORIGIN, Some(csrf(&html)), &fields);
        let (status, _, after) = self.send(request).await;
        (status, after)
    }

    /// Connect an AI as `user`, all the way.
    async fn connect(&self, user: &str, scope: &str) -> Ai {
        let cookie = self.h.signin_as(user, person(user)).await;
        let client = self.register(HOST, "Claude", CLAUDE).await;
        let back = self.review(&cookie, &self.query(&client, "read write"), scope).await;
        assert_eq!(back["state"], "kept & sent <back>");
        assert_eq!(back["iss"], ORIGIN);
        let (status, tokens) = self.trade(&client, &back["code"]).await;
        assert_eq!(status, StatusCode::OK, "{tokens}");
        assert_eq!(tokens["scope"], scope);
        Ai::from(client, &tokens)
    }

    async fn rpc(&self, host: &str, ai: &Ai, method: &str, params: Value) -> (StatusCode, Value) {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let request = Request::post("/api/mcp")
            .header(header::HOST, host)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::AUTHORIZATION, format!("Bearer {}", ai.access))
            .body(Body::from(body.to_string()))
            .unwrap();
        let (status, _, body) = self.send(request).await;
        (status, serde_json::from_str(&body).unwrap_or_default())
    }

    /// One tool call: its words, or the words it was refused with.
    async fn tool(&self, ai: &Ai, name: &str, args: Value) -> std::result::Result<String, String> {
        self.tool_at(HOST, ai, name, args).await
    }

    async fn tool_at(&self, host: &str, ai: &Ai, name: &str, args: Value) -> std::result::Result<String, String> {
        let (status, body) = self.rpc(host, ai, "tools/call", json!({ "name": name, "arguments": args })).await;
        if status != StatusCode::OK {
            return Err(status.as_u16().to_string());
        }
        let result = &body["result"];
        let words: String = result["content"]
            .as_array()
            .unwrap_or_else(|| panic!("{body}"))
            .iter()
            .filter_map(|c| c["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if result["isError"] == true {
            Err(words)
        } else {
            Ok(words)
        }
    }

    fn connection(&self) -> String {
        self.one("SELECT id FROM ai_connections ORDER BY created_at DESC, rowid DESC LIMIT 1")
    }

    async fn switch(&self, ai: &str, place: &Place, on: bool) -> (StatusCode, Value) {
        let cookie = self.app_cookie(ALICE, &self.home);
        let change = json!({ "action": "switch", "ai": ai, "space": place.id, "on": on });
        self.app(&self.home, &cookie, "/api/spaces/ais", Some(change)).await
    }
}

impl Ai {
    fn from(client: String, tokens: &Value) -> Self {
        let text = |key: &str| tokens[key].as_str().unwrap_or_else(|| panic!("{tokens}")).to_owned();
        Self { client, access: text("access_token"), refresh: text("refresh_token") }
    }
}

impl Place {
    #[allow(clippy::too_many_arguments)]
    async fn new(
        h: &Harness,
        jwks: &Server,
        escrow: &Arc<Escrow>,
        id: Uuid,
        slug: &str,
        name: &str,
        owner: &str,
        org: Option<&str>,
    ) -> Self {
        let secrets = WorkspaceSecrets::escrow(id, &**escrow).await.unwrap();
        let host = format!("{slug}.krnlcloud.test");
        let store =
            krnl_store::Store::open_for_test(&h._dir.path().join(format!("{slug}.db")), secrets.db_key()).unwrap();
        bind_workspace(&store, Some(id), true).unwrap();
        let identity =
            krnl_api::rpc::Identity { token_identifier: owner.into(), name: String::new(), email: String::new() };
        let mut app = krnl_api::App::new(store, identity, None);
        let mut config = WorkosConfig::new(format!("http://{}/jwks", jwks.address).parse().unwrap(), ISSUER);
        config.org_id = org.map(String::from);
        config.subject = org.is_none().then(|| owner.into());
        app.install_remote_auth(RemoteAuth::workos(config, Some(secrets.admin_token())).unwrap());
        app.set_allowed_hosts(vec![host.clone()]);
        app.set_public_origin(format!("https://{host}").parse().unwrap());
        app.set_mcp_origin(&format!("https://{host}"));
        app.set_session_origin(ORIGIN.into());
        app.set_provisioned_workspace(Some(id));
        let bootstrap = WorkspaceBootstrap {
            workspace_id: id,
            owner_subject: owner.into(),
            organisation: org.map(String::from),
            name: name.into(),
            seed: None,
            verification: None,
        };
        let (_, launch, research) = bootstrap_for_test(&app, bootstrap).unwrap();
        let (app, tap) = (Arc::new(app), Arc::new(Tap::default()));
        let through = tap.clone();
        let routes = krnl_api::router(app.clone()).layer(middleware::from_fn(move |req: Request, next: Next| {
            let tap = through.clone();
            async move {
                let Some(sealed) = req.headers().get(STATEMENT).map(|v| v.to_str().unwrap().to_owned()) else {
                    return next.run(req).await;
                };
                if tap.old.load(Ordering::SeqCst) {
                    return StatusCode::FORBIDDEN.into_response();
                }
                let (parts, body) = req.into_parts();
                let body = to_bytes(body, 1 << 20).await.unwrap();
                let said = (parts.uri.path().to_owned(), sealed, String::from_utf8(body.to_vec()).unwrap());
                tap.asked.lock().unwrap().push(said);
                tap.arrived.notify_one();
                if tap.hold.load(Ordering::SeqCst) {
                    std::future::pending::<()>().await;
                }
                let began = Instant::now();
                let reply = next.run(Request::from_parts(parts, Body::from(body))).await;
                *tap.spent.lock().unwrap() += began.elapsed();
                reply
            }
        }));
        let core = Server::start(routes).await;
        let conn = h.conn();
        let account: String =
            conn.query_row("SELECT id FROM accounts WHERE workos_subject = ?1", [owner], |r| r.get(0)).unwrap();
        conn.execute(
            "INSERT INTO workspaces (id, slug, owner_id, display_name, plan, seats, region, billing_state, access_state,
                 observed_state, generation, created_at, billing_access_until, workos_org_id)
             VALUES (?1, ?2, ?3, ?4, iif(?5 IS NULL, 'solo', 'team'), iif(?5 IS NULL, 1, 2), 'sin', 'trialing', 'active',
                 'ready', 1, ?6, ?7, ?5)",
            params![id.to_string(), slug, account, name, org, AUTH_TIME, ACCESS_UNTIL],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources (workspace_id, upstream_addr, provision_step, provision_generation)
             VALUES (?1, ?2, 'complete', 1)",
            params![id.to_string(), core.address.to_string()],
        )
        .unwrap();
        Self { id, host, launch, research, app, core, admin: secrets.admin_token().to_owned(), tap }
    }

    /// Hold the next call where it is, until `cut` has run.
    async fn under_way<T>(&self, call: impl Future<Output = T>, cut: impl Future<Output = ()>) -> T {
        // Calls that came before this one have said that they arrived.
        self.tap.arrived.notified().now_or_never();
        self.tap.hold.store(true, Ordering::SeqCst);
        let cut = async {
            self.tap.arrived.notified().await;
            cut.await;
        };
        let (ended, ()) = timeout(Duration::from_secs(20), async { tokio::join!(call, cut) }).await.unwrap();
        self.tap.hold.store(false, Ordering::SeqCst);
        ended
    }

    fn asked(&self) -> Vec<(String, String, String)> {
        std::mem::take(&mut *self.tap.asked.lock().unwrap())
    }
}
