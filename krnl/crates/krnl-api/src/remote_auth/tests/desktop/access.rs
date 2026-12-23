//! Renew the desktop pass on an open socket, using the same clock as the session.
use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

const PASS: &str = "/api/realtime-token";

struct Stream {
    ws: Ws,
    topic: String,
    task: tokio::task::JoinHandle<()>,
}

impl Stream {
    async fn open(home: &Home, grant: &str) -> Self {
        let pass = home.request(grant, Method::POST, PASS, AT).await;
        assert_eq!(pass.body["pass"]["expiresAt"], (AT + 300) * 1000);
        let token = &pass.body["pass"]["token"];
        let claims = crate::realtime::verify(&home.app.secrets.realtime, token.as_str().unwrap()).unwrap();
        let workspace = claims.workspaces.keys().next().unwrap();
        let topic = home.app.topics.topic(&format!("ws:{workspace}"), &format!("w{workspace}"));
        let listener = crate::bind(0).await.unwrap();
        let (port, task) = crate::serve_on_until(home.app.clone(), listener, std::future::pending()).unwrap();
        let mut stream = Stream { ws: open_socket(port).await.unwrap(), topic, task };
        stream.send("phx_join", json!({"config":{"private":true},"access_token":token})).await;
        assert_eq!(stream.next().await["payload"]["status"], "ok");
        stream
    }

    async fn send(&mut self, event: &str, payload: Value) {
        let topic = if event == "heartbeat" { "phoenix".to_owned() } else { format!("realtime:{}", self.topic) };
        let frame = json!({"topic":topic,"event":event,"payload":payload,"ref":"1"});
        self.ws.send(Message::text(frame.to_string())).await.unwrap();
    }

    async fn next(&mut self) -> Value {
        let msg = tokio::time::timeout(Duration::from_secs(5), self.ws.next()).await.unwrap().unwrap().unwrap();
        serde_json::from_str(msg.to_text().unwrap()).unwrap()
    }

    async fn renew(&mut self, pass: &Answer) {
        assert_eq!(pass.status, StatusCode::OK);
        self.send("access_token", json!({"access_token":pass.body["pass"]["token"]})).await;
        // The server has installed the pass once it answers the following heartbeat.
        self.send("heartbeat", json!({})).await;
        assert_eq!(self.next().await["topic"], "phoenix");
    }

    async fn receives(&mut self, app: &App) -> bool {
        app.hub.changed(&[json!({"topic":self.topic, "tables":["boards"]})]);
        // Once the socket has read the notice, its next heartbeat reply comes after
        // any broadcast. This checks silence without waiting for a timeout.
        app.hub.drained().await;
        self.send("heartbeat", json!({})).await;
        let mut received = false;
        loop {
            let next = self.next().await;
            if next["topic"] == "phoenix" {
                return received;
            }
            // A role change may have sent its own notice first.
            assert_eq!(next["payload"]["event"], "changed");
            received |= next["payload"]["payload"] == json!({"tables":["boards"]});
        }
    }

    async fn expect_closed(&mut self) {
        let next = tokio::time::timeout(Duration::from_secs(5), self.ws.next()).await.expect("socket stayed open");
        assert!(matches!(next, None | Some(Err(_)) | Some(Ok(Message::Close(_)))));
    }

    async fn close(self, app: &App) {
        app.begin_shutdown();
        drop(self.ws);
        self.task.await.unwrap();
    }
}

#[tokio::test]
async fn early_renewal_keeps_workspace_changes_flowing_across_the_deadline() {
    let home = Home::new().await;
    let grant = home.grant().await;
    let mut stream = Stream::open(&home, &grant).await;
    assert!(stream.receives(&home.app).await);
    home.fake.answer(200, workos_answer(&home.keys, "user_team", 4_000_000_000, "r2", true));
    for second in [246, 271, 296] {
        let pass = home.request(&grant, Method::POST, PASS, pin(&home.app, second)).await;
        stream.renew(&pass).await;
    }
    pin(&home.app, 301);
    assert!(stream.receives(&home.app).await);
    assert_eq!(home.fake.calls().len(), 2, "one sign-in and one refresh");
    stream.close(&home.app).await;
}

#[tokio::test]
async fn an_outage_does_not_extend_the_last_successful_check() {
    let home = Home::new().await;
    let grant = home.grant().await;
    let mut stream = Stream::open(&home, &grant).await;
    home.fake.answer(503, json!({}));
    let early = home.request(&grant, Method::POST, PASS, pin(&home.app, 246)).await;
    assert_eq!(early.body["pass"]["expiresAt"], (AT + 300) * 1000);
    stream.renew(&early).await;
    pin(&home.app, 299);
    assert!(stream.receives(&home.app).await);
    home.fake.answer(503, json!({}));
    let end = home.request(&grant, Method::POST, PASS, pin(&home.app, 300)).await;
    assert_eq!(end.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(!stream.receives(&home.app).await);
    stream.close(&home.app).await;
}

/// A completed attachment and a second transfer still in progress when access changes.
struct Files {
    workspace: Value,
    member: Value,
    storage_id: Value,
    download: String,
    chunk: String,
    key: String,
}

impl Files {
    async fn upload(home: &Home, grant: &str) -> Self {
        let mine = home.request(grant, Method::POST, "/api/rpc", AT).await;
        let workspace = mine.body["results"][0]["value"][0]["_id"].clone();
        let shell = home.send(grant, Method::POST, "/api/rpc", AT, workspace_query(&workspace), None).await;
        let me = &shell.body["results"][0]["value"]["me"];
        assert_eq!(me["role"], "member");
        let member = me["_id"].clone();
        let doc = home
            .app
            .store
            .write(|w| {
                w.insert(
                    krnl_core::Table::Grants,
                    crate::functions::fields(json!({
                        "workspaceId":workspace,"memberId":member,"perms":crate::access::Perms::ALL_EDIT
                    })),
                )?;
                w.insert(
                    krnl_core::Table::Docs,
                    crate::functions::fields(json!({
                        "workspaceId":workspace,"createdBy":member,"updatedBy":member,"title":"Plan",
                        "updatedAt":0,"archived":false,"markdown":""
                    })),
                )
            })
            .unwrap();
        let body = json!({
            "docId":doc, "name":"plan.json", "contentType":"application/json",
            "size":2, "sha256":hex::encode(sha256(b"{}"))
        });
        let start = || home.send(grant, Method::POST, "/api/attachments/start", AT, body.clone(), None);
        let upload = start().await;
        assert_eq!(upload.status, StatusCode::OK);
        let path = |upload: &Answer| format!("/api/attachments/{}", upload.body["uploadId"].as_str().unwrap());
        let key = upload.body["uploadKey"].as_str();
        let chunk = format!("{}/chunk/0", path(&upload));
        assert_eq!(home.send(grant, Method::PUT, &chunk, AT, json!({}), key).await.status, StatusCode::OK);
        let finish = format!("{}/finish", path(&upload));
        let file = home.send(grant, Method::POST, &finish, AT, Value::Null, key).await;
        assert_eq!(file.status, StatusCode::OK);
        let download = file.body["url"].as_str().unwrap().strip_prefix(ORIGIN).unwrap().to_owned();
        let read = home.request(grant, Method::GET, &download, AT).await;
        assert_eq!(read.status, StatusCode::OK);
        assert_eq!(read.body, json!({}));
        let pending = start().await;
        Self {
            workspace,
            member,
            storage_id: file.body["storageId"].clone(),
            download,
            chunk: format!("{}/chunk/0", path(&pending)),
            key: pending.body["uploadKey"].as_str().unwrap().to_owned(),
        }
    }

    async fn denied(&self, home: &Home, grant: &str, at: i64, status: StatusCode) {
        assert_eq!(home.request(grant, Method::GET, &self.download, at).await.status, status);
        let chunk = home.send(grant, Method::PUT, &self.chunk, at, json!({}), Some(&self.key)).await;
        assert_eq!(chunk.status, status);
    }
}

fn workspace_query(workspace: &Value) -> Value {
    json!({"calls":[{"kind":"query","path":"workspaces:get","args":{"workspaceId":workspace}}]})
}

#[tokio::test]
async fn losing_the_organisation_stops_requests_files_and_the_open_stream() {
    let home = Home::new().await;
    let grant = home.grant().await;
    let files = Files::upload(&home, &grant).await;
    let mut stream = Stream::open(&home, &grant).await;
    assert!(stream.receives(&home.app).await);
    home.fake.answer(400, json!({"error":"organization_not_found"}));
    let denied = home.request(&grant, Method::POST, PASS, pin(&home.app, 246)).await;
    assert_eq!(denied.status, StatusCode::UNAUTHORIZED);
    let at = pin(&home.app, 300);
    assert_eq!(home.request(&grant, Method::POST, "/api/rpc", at).await.status, StatusCode::UNAUTHORIZED);
    files.denied(&home, &grant, at, StatusCode::UNAUTHORIZED).await;
    stream.expect_closed().await;
    stream.close(&home.app).await;
}

#[tokio::test]
async fn signing_out_or_revoking_retires_only_that_devices_open_socket_and_pass() {
    let home = Home::new().await;
    let other = home.grant().await;
    let mut remaining = Stream::open(&home, &other).await;
    for sign_out in [true, false] {
        let signed = home.exchange(&home.code().await, &home.verifier, AT).await;
        let grant = signed.body["grant"].as_str().unwrap();
        let mut stream = Stream::open(&home, grant).await;
        let pass = home.request(grant, Method::POST, PASS, AT).await;
        assert!(stream.receives(&home.app).await);
        let answer = if sign_out {
            home.request(grant, Method::POST, protocol::SIGN_OUT, AT).await
        } else {
            let path = format!("{DEVICES}/{}", signed.body["grant_id"].as_str().unwrap());
            home.request(&other, Method::DELETE, &path, AT).await
        };
        assert_eq!(answer.status, StatusCode::OK);
        stream.expect_closed().await;
        assert!(remaining.receives(&home.app).await);
        let mut retry = Stream::open(&home, &other).await;
        retry.renew(&pass).await;
        assert!(!retry.receives(&home.app).await);
        retry.task.abort();
        stream.task.abort();
    }
    remaining.close(&home.app).await;
}

#[tokio::test]
async fn a_member_made_a_guest_has_the_same_access_as_in_the_browser() {
    let home = Home::new().await;
    let grant = home.grant().await;
    let files = Files::upload(&home, &grant).await;
    let owner = home.add_owner(&files.workspace).await;
    let mut stream = Stream::open(&home, &grant).await;
    assert!(stream.receives(&home.app).await);

    // Making someone a guest takes away the workspace grant that let them edit the page, and the
    // reply says so.
    let change = ask(
        &home.app,
        Method::POST,
        "/api/rpc",
        &[("authorization", &owner)],
        json!({"calls":[
            {"kind":"mutation","path":"members:setRole","args":{"memberId":files.member,"role":"guest"}}
        ]}),
    )
    .await;
    let lost = json!({"access":"edit","codes":0,"projects":0});
    assert_eq!(change.body["results"][0]["value"], json!({"lost":lost}));
    // What they may hear changed, so the open socket ends at once.
    stream.expect_closed().await;
    stream.task.abort();
    let mut stream = Stream::open(&home, &grant).await;
    home.fake.answer(200, workos_answer(&home.keys, "user_team", 4_000_000_000, "r2", true));
    let at = pin(&home.app, 300);
    let query = json!({"calls":[
        {"kind":"query","path":"workspaces:get","args":{"workspaceId":files.workspace}},
        {"kind":"query","path":"filesAccess:read","args":{"storageId":files.storage_id}}
    ]});
    let desktop = home.send(&grant, Method::POST, "/api/rpc", at, query.clone(), None).await;
    let access = trade(&home.app, &home.jar).await.2;
    let token = bearer(access["accessToken"].as_str().unwrap());
    let headers = [("authorization", token.as_str())];
    let web = ask(&home.app, Method::POST, "/api/rpc", &headers, query.clone()).await;
    // Signing in a new app after the change must give the same guest access.
    let signed = home.exchange(&home.code().await, &home.verifier, at).await;
    assert_eq!(signed.status, StatusCode::OK);
    let guest = signed.body["grant"].as_str().unwrap();
    let added = home.send(guest, Method::POST, "/api/rpc", at, query, None).await;
    let shell = &desktop.body["results"][0]["value"];
    assert_eq!(shell["me"]["role"], "guest");
    assert_eq!(shell["perms"]["docs"], "none");
    for response in [&desktop, &web, &added] {
        assert_eq!(shell, &response.body["results"][0]["value"]);
        let file = &response.body["results"][1];
        assert_eq!(file["status"], "success");
        assert!(file["value"].is_null());
    }
    files.denied(&home, &grant, at, StatusCode::FORBIDDEN).await;
    assert_eq!(ask(&home.app, Method::GET, &files.download, &headers, Value::Null).await.status, StatusCode::FORBIDDEN);

    // The first guest pass has ended. Guests still get workspace change notices, which name
    // only tables. The subsequent query decides which records they can read.
    assert!(!stream.receives(&home.app).await);
    let fresh = home.request(&grant, Method::POST, PASS, at).await;
    let web = ask(&home.app, Method::POST, PASS, &headers, Value::Null).await;
    let claims = |answer: &Answer| {
        crate::realtime::verify(&home.app.secrets.realtime, answer.body["pass"]["token"].as_str().unwrap()).unwrap()
    };
    assert_eq!(claims(&fresh).workspaces, claims(&web).workspaces);
    assert_eq!(claims(&fresh).user, claims(&web).user);
    stream.renew(&fresh).await;
    assert!(stream.receives(&home.app).await);
    stream.close(&home.app).await;
}
