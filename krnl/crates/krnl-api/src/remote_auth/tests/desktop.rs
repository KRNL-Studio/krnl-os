//! The hosted router with a local identity provider and pinned clocks.
use super::*;
use crate::cloud_device::{self as protocol, client::DeviceKey};

const AT: i64 = 2_000_000_000;
const ORIGIN: &str = "https://krnl.example.com";
const CALLBACK: &str = "http://127.0.0.1:47515/callback";
const DEVICES: &str = "/api/admin/devices";

fn pin(app: &App, offset: i64) -> i64 {
    let at = AT + offset;
    app.remote_auth.desktop.clock.store(at, Ordering::Relaxed);
    app.remote_auth.sessions.clock.store(at as u64, Ordering::Relaxed);
    crate::realtime::SECOND.set(Some(at as u64));
    at
}

struct Home {
    _dir: TempDir,
    app: Arc<App>,
    fake: Arc<FakeWorkos>,
    keys: Keys,
    set: Jwks,
    jar: String,
    key: DeviceKey,
    verifier: String,
}

impl Home {
    async fn new() -> Self {
        let keys = keys();
        let set = jwks(json!({ "keys": [rsa_jwk("rsa-1", &keys.rsa)] }));
        let fake = Arc::new(FakeWorkos::default());
        let dir = test_dir("krnl-desktop-home");
        let app = fixture_at(dir.path(), authkit_auth(&set, &fake));
        pin(&app, 0);
        legacy_member(&app, "user_team@example.com", "legacy|team");
        let jar =
            sign_in_through_workos(&app, &fake, workos_answer(&keys, "user_team", 4_000_000_000, "r", true)).await;
        Self {
            _dir: dir,
            app,
            fake,
            keys,
            set,
            jar,
            key: DeviceKey::generate().unwrap(),
            verifier: browser::random_token(),
        }
    }

    fn start(&self) -> String {
        let mut url = Url::parse(ORIGIN).unwrap().join(protocol::AUTHORIZE).unwrap();
        url.query_pairs_mut()
            .append_pair("redirect_uri", CALLBACK)
            .append_pair("state", &browser::random_token())
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &protocol::pkce_challenge(&self.verifier))
            .append_pair("device_key", &self.key.public())
            .append_pair("device_name", "<My computer>");
        url[url::Position::BeforePath..].to_owned()
    }

    async fn review(&self) -> String {
        let (status, h, page) = raw(&self.app, Method::GET, &self.start(), &[("cookie", &self.jar)], "").await;
        assert_eq!(status, StatusCode::OK);
        assert!(page.contains(ORIGIN) && page.contains("&lt;My computer&gt;") && !page.contains("<My computer>"));
        assert_eq!(h["cache-control"], "no-store");
        let policy = h["content-security-policy"].to_str().unwrap();
        assert!(policy.contains("frame-ancestors 'none'") && policy.ends_with("form-action 'self'"));
        page.split_once("name=\"ticket\" value=\"").unwrap().1.split('"').next().unwrap().to_owned()
    }

    async fn decide(&self, decision: &str) -> Url {
        let ticket = self.review().await;
        let (status, h, page) = raw(
            &self.app,
            Method::POST,
            protocol::AUTHORIZE,
            &[("cookie", &self.jar), FORM, ("origin", ORIGIN)],
            &format!("decision={decision}&ticket={ticket}"),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(!h.contains_key("location"));
        assert_eq!(h["cache-control"], "no-store");
        assert_eq!(h["referrer-policy"], "no-referrer");
        assert!(h["content-security-policy"].to_str().unwrap().contains("form-action 'none'"));
        assert!(!page.contains("<script"));
        let target = page.split_once(r#"http-equiv="refresh" content="0;url="#).unwrap().1.split('"').next().unwrap();
        assert!(page.contains(&format!(r#"<a href="{target}">Return to the KRNL OS desktop app</a>"#)));
        let url = Url::parse(&target.replace("&amp;", "&")).unwrap();
        assert_eq!(&url[..url::Position::AfterPath], CALLBACK);
        assert!(url.query_pairs().any(|(k, v)| k == "iss" && v == ORIGIN));
        assert!(url.query_pairs().any(|(k, v)| k == "state" && !v.is_empty()));
        url
    }

    async fn code(&self) -> String {
        let url = self.decide("allow").await;
        url.query_pairs().find(|(k, _)| k == "code").unwrap().1.into_owned()
    }

    async fn exchange(&self, code: &str, verifier: &str, at: i64) -> Answer {
        let proof = self.key.proof_at("POST", protocol::TOKEN, code, at).unwrap();
        ask(
            &self.app,
            Method::POST,
            protocol::TOKEN,
            &[(protocol::PROOF_HEADER, &proof)],
            json!({"code":code,"code_verifier":verifier,"redirect_uri":CALLBACK,"device_key":self.key.public()}),
        )
        .await
    }

    async fn grant(&self) -> String {
        let answer = self.exchange(&self.code().await, &self.verifier, AT).await;
        assert_eq!(answer.status, StatusCode::OK);
        answer.body["grant"].as_str().unwrap().to_owned()
    }

    async fn request(&self, grant: &str, method: Method, path: &str, at: i64) -> Answer {
        let body = if path == "/api/rpc" {
            json!({"calls":[{"kind":"query","path":"workspaces:mine","args":{}}]})
        } else {
            Value::Null
        };
        self.send(grant, method, path, at, body, None).await
    }

    async fn send(
        &self,
        grant: &str,
        method: Method,
        path: &str,
        at: i64,
        body: Value,
        upload: Option<&str>,
    ) -> Answer {
        let proof = self.key.proof_at(method.as_str(), path, grant, at).unwrap();
        let auth = bearer(grant);
        let mut headers = vec![("authorization", auth.as_str()), (protocol::PROOF_HEADER, proof.as_str())];
        if let Some(key) = upload {
            headers.push(("x-atlas-upload-key", key));
        }
        ask(&self.app, method, path, &headers, body).await
    }

    async fn add_owner(&self, workspace: &Value) -> String {
        let owner = sign_in_through_workos(
            &self.app,
            &self.fake,
            workos_answer(&self.keys, "user_owner", 4_000_000_000, "r", true),
        )
        .await;
        let user = my_id(&self.app, &owner).await;
        self.app
            .store
            .write(|w| {
                w.insert(
                    krnl_core::Table::Members,
                    crate::functions::fields(json!({
                        "workspaceId":workspace, "userId":user, "kind":"human", "name":"Owner", "role":"owner"
                    })),
                )?;
                Ok(())
            })
            .unwrap();
        let access = trade(&self.app, &owner).await.2;
        bearer(access["accessToken"].as_str().unwrap())
    }

    async fn refused(&self, grant: &str) {
        assert_eq!(self.request(grant, Method::POST, "/api/rpc", AT).await.status, StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn cancelling_returns_to_the_app_without_a_code() {
    let url = Home::new().await.decide("deny").await;
    assert!(url.query_pairs().any(|(k, v)| k == "error" && v == "access_denied"));
    assert!(!url.query_pairs().any(|(k, _)| k == "code"));
}

#[tokio::test]
async fn approval_requires_the_session_a_same_origin_post_and_a_one_use_form() {
    let home = Home::new().await;
    let app = &home.app;
    let info = ask(app, Method::GET, "/healthz", &[], Value::Null).await;
    assert_eq!(info.body["homeAuth"], "workos");
    assert_eq!(info.body["deviceProof"], "v2");
    assert_eq!(info.headers["cache-control"], "no-store");
    let start = home.start();
    let (status, h, _) = raw(app, Method::GET, &start, &[], "").await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(h["location"], session::SIGN_IN);
    let pending = cookie_pair(&h, "__Host-krnl_desktop").unwrap();
    let (to, flow) = start_sign_in(app).await;
    let state = to.query_pairs().find(|(k, _)| k == "state").unwrap().1.into_owned();
    home.fake.answer(200, workos_answer(&home.keys, "user_team", 4_000_000_000, "r", true));
    let (_, h, _) = raw(
        app,
        Method::GET,
        &format!("/auth/callback?code=one&state={state}"),
        &[("cookie", &format!("{pending}; {flow}"))],
        "",
    )
    .await;
    assert_eq!(h["location"], "/device/resume");
    let jar = cookie_pair(&h, "__Host-krnl_session").unwrap();
    let (status, _, page) =
        raw(app, Method::GET, "/device/resume", &[("cookie", &format!("{pending}; {jar}"))], "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(page.contains("Approve"));
    for bad in [start.replace("127.0.0.1", "localhost"), start.replace("S256", "plain")] {
        assert_eq!(raw(app, Method::GET, &bad, &[], "").await.0, StatusCode::BAD_REQUEST);
    }
    let form = format!("ticket={}&decision=allow", home.review().await);
    for headers in [
        vec![FORM, ("cookie", home.jar.as_str())],
        vec![FORM, ("cookie", &home.jar), ("origin", "https://other.example.com")],
        vec![FORM, ("cookie", &jar), ("origin", ORIGIN)],
    ] {
        assert_eq!(raw(app, Method::POST, protocol::AUTHORIZE, &headers, &form).await.0, StatusCode::FORBIDDEN);
    }
    assert_eq!(
        raw(app, Method::POST, protocol::AUTHORIZE, &[FORM, ("cookie", &home.jar), ("origin", ORIGIN)], &form).await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn one_use_code_pkce_proof_clock_and_sign_out() {
    let home = Home::new().await;
    assert_eq!(home.exchange(&browser::random_token(), &home.verifier, AT).await.status, StatusCode::BAD_REQUEST);
    assert_eq!(home.exchange(&home.code().await, &browser::random_token(), AT).await.status, StatusCode::BAD_REQUEST);
    let code = home.code().await;
    let skewed = home.exchange(&code, &home.verifier, AT - 121).await;
    assert_eq!(skewed.status, StatusCode::UNAUTHORIZED);
    assert_eq!(skewed.body, json!({"error":"proof_clock","now":AT}));
    let answer = home.exchange(&code, &home.verifier, AT).await;
    assert_eq!(answer.status, StatusCode::OK);
    assert_eq!(home.exchange(&code, &home.verifier, AT).await.status, StatusCode::BAD_REQUEST);
    let grant = answer.body["grant"].as_str().unwrap();
    assert!(grant.starts_with(protocol::HOME_PREFIX));
    assert!(home.app.remote_auth.verify_sign_in(grant).await.is_none());
    for proof in [
        String::new(),
        DeviceKey::generate().unwrap().proof_at("POST", "/api/rpc", grant, AT).unwrap(),
        home.key.proof_at("GET", "/api/rpc", grant, AT).unwrap(),
        home.key.proof_at("POST", "/api/rpc?other", grant, AT).unwrap(),
    ] {
        let bad = ask(
            &home.app,
            Method::POST,
            "/api/rpc",
            &[("authorization", &bearer(grant)), (protocol::PROOF_HEADER, &proof)],
            json!({}),
        )
        .await;
        assert_eq!(bad.status, StatusCode::UNAUTHORIZED);
        assert!(!bad.headers.contains_key(protocol::CLOCK_HEADER));
    }
    let skewed = home.request(grant, Method::POST, "/api/rpc", AT + 121).await;
    assert_eq!(skewed.headers[protocol::CLOCK_HEADER], AT.to_string());
    let mine = home.request(grant, Method::POST, "/api/rpc", AT).await;
    assert_eq!(mine.body["results"][0]["value"][0]["name"], "KRNL");
    let pass = home.request(grant, Method::POST, "/api/realtime-token", AT).await;
    assert!(pass.body["pass"]["token"].is_string());
    assert_eq!(home.request(grant, Method::POST, protocol::SIGN_OUT, AT).await.status, StatusCode::OK);
    home.refused(grant).await;
}

#[tokio::test]
async fn anonymous_sign_in_limits_do_not_stop_sign_out_or_revocation() {
    let home = Home::new().await;
    let here = home.grant().await;
    let other = home.grant().await;
    let access = trade(&home.app, &home.jar).await.2;
    let auth = bearer(access["accessToken"].as_str().unwrap());
    let headers = [("authorization", auth.as_str())];

    // All requests use the same address. The initial sign-ins have already used some of its allowance.
    let mut status = StatusCode::BAD_REQUEST;
    for _ in 0..=60 {
        status = raw(&home.app, Method::GET, protocol::AUTHORIZE, &[], "").await.0;
        if status == StatusCode::TOO_MANY_REQUESTS {
            break;
        }
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let out = home.request(&here, Method::POST, protocol::SIGN_OUT, AT).await;
    assert_eq!(out.status, StatusCode::OK);
    home.refused(&here).await;
    let listed = ask(&home.app, Method::GET, DEVICES, &headers, Value::Null).await;
    assert_eq!(listed.status, StatusCode::OK);
    assert_eq!(listed.body["devices"].as_array().unwrap().len(), 1);
    let path = format!("{DEVICES}/{}", listed.body["devices"][0]["id"].as_str().unwrap());
    let revoked = ask(&home.app, Method::DELETE, &path, &headers, Value::Null).await;
    assert_eq!(revoked.status, StatusCode::OK);
    home.refused(&other).await;
    for response in [out, listed, revoked] {
        assert_eq!(response.headers["cache-control"], "no-store");
        assert_eq!(response.headers["x-frame-options"], "DENY");
        assert_eq!(response.headers["referrer-policy"], "no-referrer");
    }
}

#[tokio::test]
async fn listed_for_the_person_but_not_a_stranger_and_revocable() {
    let home = Home::new().await;
    let grant = home.grant().await;
    let listed = home.request(&grant, Method::GET, &format!("{DEVICES}?mine=true"), AT).await;
    assert_eq!(listed.body["devices"][0]["device"], "<My computer>");
    assert!(!listed.body.to_string().contains(&grant));
    let path = format!("{DEVICES}/{}", listed.body["devices"][0]["id"].as_str().unwrap());
    let other =
        sign_in_through_workos(&home.app, &home.fake, workos_answer(&home.keys, "user_else", 4_000_000_000, "r", true))
            .await;
    let token = |body: Value| bearer(body["accessToken"].as_str().unwrap());
    let theirs = token(trade(&home.app, &other).await.2);
    let mine = token(trade(&home.app, &home.jar).await.2);
    let headers = [("authorization", theirs.as_str())];
    assert_eq!(ask(&home.app, Method::GET, DEVICES, &headers, Value::Null).await.body["devices"], json!([]));
    assert_eq!(ask(&home.app, Method::DELETE, &path, &headers, Value::Null).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        ask(&home.app, Method::DELETE, &format!("{path}?mine=true"), &[("authorization", &mine)], Value::Null)
            .await
            .status,
        StatusCode::OK
    );
    home.refused(&grant).await;
}

#[tokio::test]
async fn a_workspace_owner_can_revoke_a_members_device() {
    let home = Home::new().await;
    let grant = home.grant().await;
    let mine = home.request(&grant, Method::POST, "/api/rpc", AT).await;
    let workspace = &mine.body["results"][0]["value"][0]["_id"];
    let token = home.add_owner(workspace).await;
    let headers = [("authorization", token.as_str())];
    let list = ask(&home.app, Method::GET, DEVICES, &headers, Value::Null).await;
    let own = ask(&home.app, Method::GET, &format!("{DEVICES}?mine=true"), &headers, Value::Null).await;
    assert_eq!(own.body["devices"], json!([]));
    let id = list.body["devices"][0]["id"].as_str().unwrap();
    let path = format!("{DEVICES}/{id}");
    let personal = format!("{path}?mine=true");
    assert_eq!(ask(&home.app, Method::DELETE, &personal, &headers, Value::Null).await.status, StatusCode::NOT_FOUND);
    assert_eq!(ask(&home.app, Method::DELETE, &path, &headers, Value::Null).await.status, StatusCode::OK);
    home.refused(&grant).await;
}

#[tokio::test]
async fn idle_or_removed_grants_stop_working() {
    let home = Home::new().await;
    let grant = home.grant().await;
    home.app
        .store
        .write(|w| {
            w.conn().execute("update desktopGrants set seen=?1", [AT - 30 * 86400])?;
            Ok(())
        })
        .unwrap();
    home.refused(&grant).await;
    let grant = home.grant().await;
    let mine = home.request(&grant, Method::POST, "/api/rpc", AT).await;
    let workspace = &mine.body["results"][0]["value"][0]["_id"];
    let access = trade(&home.app, &home.jar).await.2;
    let left = ask(
        &home.app,
        Method::POST,
        "/api/rpc",
        &[("authorization", &bearer(access["accessToken"].as_str().unwrap()))],
        json!({"calls":[{"kind":"mutation","path":"members:leave","args":{"workspaceId":workspace}}]}),
    )
    .await;
    assert_eq!(left.body["results"][0]["status"], "success");
    home.refused(&grant).await;
    assert_eq!(home.exchange(&home.code().await, &home.verifier, AT).await.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_restart_checks_the_organisation_again_and_refusal_ends_access() {
    let mut home = Home::new().await;
    let grant = home.grant().await;
    let Home { app, .. } = home;
    drop(app);
    home.app = fixture_at(home._dir.path(), authkit_auth(&home.set, &home.fake));
    pin(&home.app, 0);
    home.fake.answer(400, json!({"error":"organization_not_found"}));
    home.refused(&grant).await;
    home.refused(&grant).await;
}

#[tokio::test]
async fn token_servers_do_not_offer_desktop_grants() {
    let (_dir, app) = hosted_app("desktop-token", RemoteAuth::tokens(&tokens_json(), None).unwrap(), |_| {});
    assert_eq!(ask(&app, Method::GET, "/healthz", &[], Value::Null).await.body["homeAuth"], "token");
    assert_eq!(ask(&app, Method::POST, protocol::TOKEN, &[], json!({})).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_code_expires_after_two_minutes_and_a_fresh_sign_in_still_works() {
    let home = Home::new().await;
    let code = home.code().await;
    let at = pin(&home.app, 120);
    assert_eq!(home.exchange(&code, &home.verifier, at).await.status, StatusCode::BAD_REQUEST);
    assert_eq!(home.exchange(&home.code().await, &home.verifier, at).await.status, StatusCode::OK);
}

mod access;

#[tokio::test]
async fn v2_checks_the_exact_exchange_and_rpc_body_before_use() {
    let home = Home::new().await;
    let code = home.code().await;
    let body =
        json!({"code":code,"code_verifier":home.verifier,"redirect_uri":CALLBACK,"device_key":home.key.public()});
    let proof = home.key.body_proof_at("POST", protocol::TOKEN, &code, AT, body.to_string().as_bytes()).unwrap();
    let headers = [(protocol::PROOF_HEADER, proof.as_str())];
    let mut changed = body.clone();
    changed["code_verifier"] = browser::random_token().into();
    assert_eq!(ask(&home.app, Method::POST, protocol::TOKEN, &headers, changed).await.status, StatusCode::UNAUTHORIZED);
    let signed = ask(&home.app, Method::POST, protocol::TOKEN, &headers, body).await;
    assert_eq!(signed.status, StatusCode::OK);
    let grant = signed.body["grant"].as_str().unwrap();
    let body = json!({"calls":[{"kind":"query","path":"workspaces:mine","args":{}}]});
    let proof = home.key.body_proof_at("POST", "/api/rpc", grant, AT, body.to_string().as_bytes()).unwrap();
    let auth = bearer(grant);
    let headers = [("authorization", auth.as_str()), (protocol::PROOF_HEADER, proof.as_str())];
    for changed in [json!({"calls":[]}), Value::Null] {
        assert_eq!(ask(&home.app, Method::POST, "/api/rpc", &headers, changed).await.status, StatusCode::UNAUTHORIZED);
    }
    // Replacing the digest as well as the body cannot repair the signature.
    let changed = json!({"calls":[]});
    let forged = proof.replace(
        &hex::encode(sha256(body.to_string().as_bytes())),
        &hex::encode(sha256(changed.to_string().as_bytes())),
    );
    let replaced = [("authorization", auth.as_str()), (protocol::PROOF_HEADER, forged.as_str())];
    assert_eq!(ask(&home.app, Method::POST, "/api/rpc", &replaced, changed).await.status, StatusCode::UNAUTHORIZED);
    let answer = ask(&home.app, Method::POST, "/api/rpc", &headers, body).await;
    assert_eq!(answer.body["results"][0]["status"], "success");
    assert_eq!(home.request(grant, Method::POST, "/api/rpc", AT).await.status, StatusCode::OK);
}

#[tokio::test]
async fn a_fenced_sign_out_survives_restart_before_or_after_the_fence_lifts() {
    fn rows(app: &App) -> (i64, i64) {
        app.store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select (select count(*) from browserSessions), (select count(*) from desktopGrants)",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .unwrap()
    }

    for restart_fenced in [false, true] {
        let mut home = Home::new().await;
        let grant = home.grant().await;
        home.app.install_maintenance([4; 32]).unwrap();
        home.app.set_read_only(true).unwrap();
        let (status, _, _) =
            raw(&home.app, Method::POST, session::SIGN_OUT, &[("cookie", &home.jar), JSON], "{}").await;
        assert_eq!(status, StatusCode::OK);
        home.refused(&grant).await;
        assert_eq!(rows(&home.app), (1, 1));
        if restart_fenced {
            drop(home.app);
            home.app = fixture_at(home._dir.path(), authkit_auth(&home.set, &home.fake));
            pin(&home.app, 0);
            home.app.install_maintenance([4; 32]).unwrap();
            assert!(home.app.read_only());
            home.refused(&grant).await;
            assert_eq!(rows(&home.app), (1, 1));
        }
        home.app.set_read_only(false).unwrap();
        assert_eq!(rows(&home.app), (0, 0));
        drop(home.app);
        home.app = fixture_at(home._dir.path(), authkit_auth(&home.set, &home.fake));
        pin(&home.app, 0);
        home.refused(&grant).await;
        assert_eq!(home.fake.calls().len(), 1);
    }
}

#[tokio::test]
async fn one_person_at_the_grant_limit_does_not_block_another() {
    let mut home = Home::new().await;
    home.grant().await;
    home.app
        .store
        .write(|w| {
            w.conn().execute_batch(
                "with recursive n(i) as (values(1) union all select i+1 from n where i<999)
             insert into desktopGrants(hash,id,session,subject,device,public,created,seen)
             select 'hash-'||i,'id-'||i,session,subject,device,public,created,seen from desktopGrants,n",
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(home.exchange(&home.code().await, &home.verifier, AT).await.status, StatusCode::FORBIDDEN);
    home.jar = sign_in_through_workos(
        &home.app,
        &home.fake,
        workos_answer(&home.keys, "user_other", 4_000_000_000, "r2", true),
    )
    .await;
    home.grant().await;
}

#[tokio::test]
async fn desktop_review_and_return_share_the_script_free_stylesheet() {
    let home = Home::new().await;
    let (_, headers, html) = raw(&home.app, Method::GET, &home.start(), &[("cookie", &home.jar)], "").await;
    crate::theme::assert_sheet(&html, &headers);
    let ticket = home.review().await;
    let (_, headers, html) = raw(
        &home.app,
        Method::POST,
        protocol::AUTHORIZE,
        &[("cookie", &home.jar), FORM, ("origin", ORIGIN)],
        &format!("decision=deny&ticket={ticket}"),
    )
    .await;
    crate::theme::assert_sheet(&html, &headers);
}
