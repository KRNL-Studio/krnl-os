//! The attachment routes (hub/server/files.ts:281-355) through the app's router, as files.test.ts
//! drives handleAttachment.
use crate::functions::world::{bearer, hosted_person, World};
use crate::{App, Identity};
use axum::body::{to_bytes, Body};
use axum::http::{HeaderMap, Request};
use base64::Engine;
use krnl_core::Table;
use krnl_store::{rusqlite::params, Store};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tower::ServiceExt;
const CHUNK: usize = crate::storage::ATTACHMENT_CHUNK_BYTES;
fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
struct Got {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
}
impl Got {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|_| panic!("HTTP {}: {:?}", self.status, String::from_utf8_lossy(&self.body)))
    }
    fn error(&self) -> (u16, String) {
        (self.status, self.json()["error"].as_str().unwrap().into())
    }
}
fn at(url: &str) -> &str {
    url.find("/api/").map_or(url, |i| &url[i..])
}
async fn send(app: &Arc<App>, method: &str, path: &str, auth: Option<&str>, key: Option<&str>, bytes: &[u8]) -> Got {
    let mut req = Request::builder()
        .method(method)
        .uri(at(path))
        .header("host", "127.0.0.1:0")
        .header("content-type", "image/png");
    if let Some(auth) = auth {
        req = req.header("authorization", format!("Bearer {auth}"));
    }
    if let Some(key) = key {
        req = req.header("x-atlas-upload-key", key);
    }
    let res = crate::router(app.clone()).oneshot(req.body(Body::from(bytes.to_vec())).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    let headers = res.headers().clone();
    Got { status, headers, body: to_bytes(res.into_body(), 10 * 1024 * 1024).await.unwrap().to_vec() }
}
async fn agent_send(app: &Arc<App>, token: &str, method: &str, path: &str, key: Option<&str>, bytes: &[u8]) -> Got {
    let mut req = Request::builder()
        .method(method)
        .uri(at(path))
        .header("host", "127.0.0.1:0")
        .header("authorization", format!("Bearer {token}"))
        .header("x-atlas-agent", "agent@test");
    if let Some(key) = key {
        req = req.header("x-atlas-upload-key", key);
    }
    let res = crate::router(app.clone()).oneshot(req.body(Body::from(bytes.to_vec())).unwrap()).await.unwrap();
    let status = res.status().as_u16();
    let headers = res.headers().clone();
    Got { status, headers, body: to_bytes(res.into_body(), 16000).await.unwrap().to_vec() }
}
async fn request(w: &World, method: &str, path: &str, bytes: &[u8]) -> (u16, Vec<u8>) {
    let g = send(&w.app, method, path, Some(&w.app.token), None, bytes).await;
    (g.status, g.body)
}
fn doc(w: &World) -> String {
    w.put(Table::Docs,json!({"workspaceId":w.ws,"title":"HTTP attachment","createdBy":w.me,"updatedBy":w.me,"updatedAt":0,"archived":false,"markdown":""}))
}
fn start_body(doc: &str, bytes: &[u8]) -> Value {
    json!({"docId":doc,"name":"private.pdf","contentType":"application/pdf","size":bytes.len(),"sha256":digest(bytes)})
}
async fn start_request(app: &Arc<App>, a: &Value) -> Got {
    send(app, "POST", "/api/attachments/start", Some(&app.token), None, a.to_string().as_bytes()).await
}
async fn start(app: &Arc<App>, doc: &str, bytes: &[u8]) -> Value {
    let got = start_request(app, &start_body(doc, bytes)).await;
    assert_eq!(got.status, 200, "{}", got.json());
    got.json()
}
fn key(s: &Value) -> &str {
    s["uploadKey"].as_str().unwrap()
}
fn chunk_path(s: &Value, n: usize) -> String {
    format!("/api/attachments/{}/chunk/{n}", s["uploadId"].as_str().unwrap())
}
fn finish_path(s: &Value) -> String {
    format!("/api/attachments/{}/finish", s["uploadId"].as_str().unwrap())
}
async fn chunk(app: &Arc<App>, s: &Value, n: usize, bytes: &[u8]) -> Got {
    send(app, "PUT", &chunk_path(s, n), Some(&app.token), Some(key(s)), bytes).await
}
async fn finish(app: &Arc<App>, s: &Value) -> Got {
    send(app, "POST", &finish_path(s), Some(&app.token), Some(key(s)), b"").await
}
fn reopen(mut w: World, identity: Identity) -> World {
    let path = w.app.store.path().to_owned();
    drop(w.app);
    w.app = Arc::new(App::new(Store::open_for_test(&path, &[6; 32]).unwrap(), identity, None));
    w
}
fn count(app: &Arc<App>, table: &str) -> u64 {
    assert!(["ops", "_storage", "docMedia", "fileChunks", "fileUploads", "fileUploadChunks"].contains(&table));
    app.store.read(|r| Ok(r.conn().query_row(&format!("select count(*) from {table}"), [], |r| r.get(0))?)).unwrap()
}
// TS: hub/server/files.test.ts:347,369; hub/server/handler.test.ts:81.
#[tokio::test]
async fn public_signed_board_upload_and_private_download_controls() {
    let w = World::new("attachment-board-control");
    let b = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":"Board"}));
    let b = b.as_str().unwrap();
    let link = w.ok(&w.owner, "boards:uploadUrl", json!({"boardId":b}));
    let path = link.as_str().unwrap().split_once("/api/").unwrap().1;
    let path = format!("/api/{path}");
    let (status, bytes) = request(&w, "POST", &path, b"old board bytes").await;
    assert_eq!(status, 200);
    let stored: Value = serde_json::from_slice(&bytes).unwrap();
    let id = stored["storageId"].as_str().unwrap();
    assert_eq!(request(&w, "POST", &path, b"replacement").await.0, 403);
    let raw = w.app.store.read(|r| Ok(r.get(Table::Storage, id)?.unwrap())).unwrap();
    let private = crate::storage::public_url(
        &w.app,
        raw["path"].as_str().unwrap(),
        Some(id),
        Some(&crate::storage::context_for(&w.owner)),
    );
    let path = format!("/api/{}", private.split_once("/api/").unwrap().1);
    assert_eq!(request(&w, "GET", &path, b"").await.0, 403);
    let url = w.ok(&w.owner, "boards:addMedia", json!({"boardId":b,"storageId":id,"name":"0123456789abcdef.png"}));
    let path = format!("/api/{}", url.as_str().unwrap().split_once("/api/").unwrap().1);
    assert_eq!(request(&w, "GET", &path, b"").await, (200, b"old board bytes".to_vec()));
    assert_eq!(request(&w, "GET", path.split('?').next().unwrap(), b"").await.0, 403);
}

// TS: hub/server/files.test.ts:89; hub/server/handler.test.ts:141 (native direct paths).
#[tokio::test]
async fn public_round_trip_71_bytes_and_multiple_chunks_with_idempotent_finish_and_api_readback() {
    for mut bytes in [vec![0x71; 71], vec![0x3a; 5 * CHUNK + 71]] {
        if bytes.len() > 71 {
            bytes[42] = 0xff;
        }
        let w = World::new("attachment-round-trip");
        let d = doc(&w);
        let initial_ops = count(&w.app, "ops");
        let session = start(&w.app, &d, &bytes).await;
        assert_eq!(session["chunkBytes"], CHUNK);
        for (n, part) in bytes.chunks(CHUNK).enumerate() {
            let got = chunk(&w.app, &session, n, part).await;
            assert_eq!(got.status, 200, "{}", got.json());
            assert_eq!(got.json()["nextIndex"], n + 1);
            assert_eq!(got.json()["receivedBytes"], ((n + 1) * CHUNK).min(bytes.len()));
        }
        assert_eq!(count(&w.app, "ops"), initial_ops, "sidecars are not domain ops");
        let file = finish(&w.app, &session).await;
        assert_eq!(file.status, 200, "{}", file.json());
        let file = file.json();
        assert_eq!(file["name"], "private.pdf");
        assert_eq!(file["size"], bytes.len());
        assert_eq!(file["contentType"], "application/pdf");
        let ops = count(&w.app, "ops");
        let again = finish(&w.app, &session).await;
        assert_eq!(again.status, 200);
        assert_eq!(again.json()["storageId"], file["storageId"]);
        assert_eq!(count(&w.app, "ops"), ops);
        assert_eq!(count(&w.app, "docMedia"), 1);
        assert_eq!(count(&w.app, "_storage"), 1);
        assert_eq!(count(&w.app, "fileUploadChunks"), 0);
        let got = send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await;
        assert_eq!(got.status, 200);
        assert_eq!(got.body, bytes);
        let age: u64 =
            got.headers["cache-control"].to_str().unwrap().strip_prefix("private, max-age=").unwrap().parse().unwrap();
        assert!((1..=600).contains(&age));
        assert_eq!(got.headers["x-content-type-options"], "nosniff");
        assert!(got.headers["content-disposition"].to_str().unwrap().contains("attachment"));
        let unsigned = file["url"].as_str().unwrap().split('?').next().unwrap();
        assert_eq!(send(&w.app, "GET", unsigned, None, None, b"").await.status, 403);
        let calls = json!({"calls":[
            {"kind":"query","path":"filesAccess:read","args":{"storageId":file["storageId"]}},
            {"kind":"query","path":"filesAccess:list","args":{"docId":d}},
            {"kind":"query","path":"filesAccess:canUpload","args":{"docId":d}},
            {"kind":"query","path":"filesAccess:authorize","args":{"storageId":file["storageId"],"credential":{"tokenHash":"fake","agent":"fake"}}}
        ]});
        let read =
            send(&w.app, "POST", "/api/rpc", Some(&w.app.token), None, calls.to_string().as_bytes()).await.json();
        assert_eq!(read["results"][0]["value"]["storageId"], file["storageId"]);
        assert_eq!(read["results"][1]["value"][0]["storageId"], file["storageId"]);
        assert_eq!(read["results"][2]["errorMessage"], "Could not find public function for 'filesAccess:canUpload'");
        assert_eq!(read["results"][3]["errorMessage"], "Could not find public function for 'filesAccess:authorize'");
        assert_eq!(
            chunk(&w.app, &session, 0, &bytes[..bytes.len().min(CHUNK)]).await.error(),
            (409, "Upload is already complete".into())
        );
    }
}

// TS: hub/server/files.test.ts:313.
#[tokio::test]
async fn chunks_enforce_order_size_capability_owner_and_identical_retries() {
    let mut w = World::new("attachment-chunks");
    let bytes = vec![7; CHUNK + 2];
    let session = start(&w.app, &doc(&w), &bytes).await;
    assert_eq!(chunk(&w.app, &session, 1, &bytes[CHUNK..]).await.error(), (409, "Upload chunks in order".into()));
    assert_eq!(chunk(&w.app, &session, 0, b"short").await.error(), (400, "Chunk has the wrong size".into()));
    let path = chunk_path(&session, 0);
    assert_eq!(
        send(&w.app, "PUT", &path, Some(&w.app.token), None, &bytes[..CHUNK]).await.error(),
        (403, "Upload capability required".into())
    );
    assert_eq!(
        send(&w.app, "PUT", &path, Some(&w.app.token), Some(&"A".repeat(43)), &bytes[..CHUNK]).await.error(),
        (403, "Upload expired or unavailable".into())
    );
    let (viewer, _) = w.join("viewer");
    w = reopen(w, viewer);
    assert_eq!(
        chunk(&w.app, &session, 0, &bytes[..CHUNK]).await.error(),
        (403, "Upload expired or unavailable".into())
    );
    let owner = w.owner.clone();
    w = reopen(w, owner);
    let first = chunk(&w.app, &session, 0, &bytes[..CHUNK]).await.json();
    assert_eq!(chunk(&w.app, &session, 0, &bytes[..CHUNK]).await.json(), first);
    assert_eq!(
        chunk(&w.app, &session, 0, &vec![8; CHUNK]).await.error(),
        (409, "Chunk retry differs from the original".into())
    );
    assert_eq!(chunk(&w.app, &session, 1, &bytes[CHUNK..]).await.status, 200);
    assert_eq!(finish(&w.app, &session).await.status, 200);
}

// TS: hub/server/files.test.ts:326; all HTTP-only refusal messages not reached there.
#[tokio::test]
async fn body_whole_file_checksum_content_type_and_zero_byte_rules() {
    let w = World::new("attachment-validation");
    let d = doc(&w);
    for raw in ["{", "null", "[]", "{}"] {
        let got = send(&w.app, "POST", "/api/attachments/start", Some(&w.app.token), None, raw.as_bytes()).await;
        assert_eq!(got.status, 400);
    }
    assert_eq!(
        send(&w.app, "POST", "/api/attachments/start", Some(&w.app.token), None, &vec![b' '; 16385]).await.error(),
        (413, "Request body too large".into())
    );
    for size in [json!(-1), json!(1.5), json!(100 * 1024 * 1024 + 1), Value::Null, json!("71")] {
        let mut a = start_body(&d, b"a");
        a["size"] = size;
        assert_eq!(start_request(&w.app, &a).await.error(), (400, "Invalid upload request (100 MB maximum)".into()));
    }
    let mut a = start_body(&d, b"a");
    a["sha256"] = json!("bad");
    assert_eq!(start_request(&w.app, &a).await.error(), (400, "A SHA-256 digest is required".into()));
    a["sha256"] = json!(digest(b"a"));
    a["contentType"] = json!("text/plain\r\nx: y");
    assert_eq!(start_request(&w.app, &a).await.error(), (400, "Invalid content type".into()));
    let s = start(&w.app, &d, &vec![0; CHUNK + 1]).await;
    assert_eq!(chunk(&w.app, &s, 0, &vec![0; CHUNK + 1]).await.error(), (413, "Request body too large".into()));
    let mut a = start_body(&d, b"wrong");
    a["sha256"] = json!("0".repeat(64));
    let wrong = start_request(&w.app, &a).await.json();
    assert_eq!(chunk(&w.app, &wrong, 0, b"wrong").await.status, 200);
    assert_eq!(finish(&w.app, &wrong).await.error(), (422, "Upload checksum does not match".into()));
    assert_eq!(count(&w.app, "_storage"), 0);
    assert_eq!(count(&w.app, "fileChunks"), 0);
    let empty = start(&w.app, &d, b"").await;
    assert_eq!(chunk(&w.app, &empty, 0, b"").await.error(), (400, "Chunk has the wrong size".into()));
    let path = finish_path(&empty);
    assert_eq!(
        send(&w.app, "POST", &path, Some(&w.app.token), Some(key(&empty)), b"x").await.error(),
        (400, "Finish request must be empty".into())
    );
    assert_eq!(
        send(&w.app, "POST", &path, Some(&w.app.token), Some(key(&empty)), &vec![0; 1025]).await.error(),
        (413, "Request body too large".into())
    );
    let file = finish(&w.app, &empty).await.json();
    assert_eq!(file["size"], 0);
    assert!(send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await.body.is_empty());
    // Both accepted digest encodings, with the source's case folding and MIME/name rules.
    for hash in [digest(b"a").to_uppercase(), base64::engine::general_purpose::STANDARD.encode(Sha256::digest(b"a"))] {
        let mut a = start_body(&d, b"a");
        a["sha256"] = json!(hash);
        a["contentType"] = json!("TEXT/PLAIN");
        a["name"] = json!("../bad\r\nname.txt");
        let s = start_request(&w.app, &a).await.json();
        assert_eq!(chunk(&w.app, &s, 0, b"a").await.status, 200);
        let file = finish(&w.app, &s).await.json();
        assert_eq!(file["name"], ".._bad__name.txt");
        assert_eq!(file["contentType"], "text/plain");
    }
}

// TS: hub/server/files.test.ts:337; handler.test.ts:233, native Host and launch identity controls.
#[tokio::test]
async fn authentication_and_refusals_precede_body_capability_and_access_checks() {
    let mut w = World::new("attachment-auth");
    let d = doc(&w);
    for auth in [None, Some("invalid-token")] {
        assert_eq!(
            send(&w.app, "POST", "/api/attachments/start", auth, None, &vec![0; 17000]).await.error(),
            (401, "Authentication required".into())
        );
        assert_eq!(send(&w.app, "POST", "/api/attachments/not-a-route", auth, None, b"").await.status, 401);
    }
    for (method, path) in [
        ("GET", "/api/attachments/start"),
        ("POST", "/api/attachments/invalid/finish"),
        ("PUT", "/api/attachments/00000000-0000-0000-0000-000000000000/chunk/00"),
    ] {
        assert_eq!(send(&w.app, method, path, Some(&w.app.token), None, b"").await.error(), (404, "Not found".into()));
    }
    let req = Request::builder()
        .method("POST")
        .uri("/api/attachments/start")
        .header("host", "untrusted.example")
        .header("authorization", format!("Bearer {}", w.app.token))
        .body(Body::empty())
        .unwrap();
    assert_eq!(crate::router(w.app.clone()).oneshot(req).await.unwrap().status(), 403);
    let mut a = start_body(&d, b"a");
    a["identity"] = json!({"tokenIdentifier":"test|attacker"});
    a["workspaceId"] = json!("foreign");
    a["memberId"] = json!("foreign");
    a["proof"] = json!("caller proof");
    let s = start_request(&w.app, &a).await.json();
    let stored: (String, String, String, String) = w
        .app
        .store
        .read(|r| {
            Ok(r.conn().query_row(
                "select member_id,workspace_id,key_hash,owner_hash from fileUploads where id=?1",
                [s["uploadId"].as_str().unwrap()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?)
        })
        .unwrap();
    assert_eq!((stored.0, stored.1), (w.me.clone(), w.ws.clone()));
    assert_eq!(stored.2, digest(key(&s).as_bytes()));
    assert_eq!(stored.3.len(), 64);
    assert_ne!(stored.3, w.app.token);
    // TS: hub/server/files.test.ts:343-344, a verified person outside the document's workspace.
    let outsider = crate::functions::world::person("outsider");
    w.ok(&outsider, "users:ensure", json!({}));
    w = reopen(w, outsider);
    assert_eq!(
        start_request(&w.app, &start_body(&d, b"foreign")).await.error(),
        (403, "No access to that workspace".into())
    );
    let owner = w.owner.clone();
    w = reopen(w, owner);
    let bad = w.put(Table::Docs, json!({"title":"Imported without workspace"}));
    assert_eq!(start_request(&w.app, &start_body(&bad, b"a")).await.status, 403);
    w.patch(Table::Members, &w.me, json!({"workspaceId":null}));
    assert_eq!(finish(&w.app, &s).await.status, 403);
    assert_eq!(count(&w.app, "_storage"), 0);
}

// TS: hub/server/files.test.ts:337 (finish recheck); chunk calls recheck too.
#[tokio::test]
async fn folder_member_document_and_upload_owner_access_is_current() {
    for revoked in ["folder", "member", "document", "owner"] {
        let mut w = World::new("attachment-revoked");
        let (viewer, member) = w.join("viewer");
        w = reopen(w, viewer);
        let app = w.app.clone();
        let project = w.put(
            Table::Projects,
            json!({"workspaceId":w.ws,"name":"P","key":"P","status":"active","nextIssueNumber":1,"order":0}),
        );
        let folder = w.put(Table::Folders, json!({"workspaceId":w.ws,"projectId":project,"name":"F","order":0}));
        let d = doc(&w);
        w.patch(Table::Docs, &d, json!({"projectId":project,"folderId":folder}));
        let s = start(&app, &d, b"revoked").await;
        assert_eq!(chunk(&app, &s, 0, b"revoked").await.status, 200);
        match revoked {
            "folder" => w.patch(Table::Folders, &folder, json!({"restrictedTo":[]})),
            "member" => w.patch(Table::Members, &member, json!({"removed":true})),
            "document" => w.patch(Table::Docs, &d, json!({"archived":true})),
            _ => {
                // The same current caller can edit at the new destination, but this session cannot move.
                let ws = w.ok(&w.owner, "workspaces:create", json!({"name":"Moved"}));
                let user =
                    w.app.store.read(|r| Ok(r.get(Table::Members, &member)?.unwrap()["userId"].clone())).unwrap();
                w.put(
                    Table::Members,
                    json!({"workspaceId":ws,"kind":"human","userId":user,"role":"owner","name":"Viewer"}),
                );
                w.patch(Table::Docs, &d, json!({"workspaceId":ws,"projectId":null,"folderId":null}));
            }
        }
        let got = finish(&app, &s).await;
        assert_eq!(got.status, if revoked == "document" { 404 } else { 403 }, "{revoked}: {}", got.json());
        if revoked == "owner" {
            assert_eq!(got.json()["error"], "Upload owner changed");
        }
        assert_eq!(chunk(&app, &s, 0, b"revoked").await.status, got.status);
        assert_eq!(count(&w.app, "_storage"), 0);
        assert_eq!(count(&w.app, "fileChunks"), 0);
        assert_eq!(count(&w.app, "fileUploadChunks"), 1);
    }
}

// TS: hub/server/files.test.ts:302-311. Chunk and finish requests leave expired sessions; the next start
// clears them, at most 100 at a time (files.ts:216,292). Sessions survive a reopen.
#[tokio::test]
async fn unfinished_expired_and_reopened_sessions_have_no_public_bytes_and_cleanup_is_bounded() {
    let mut w = World::new("attachment-expiry");
    let d = doc(&w);
    let s = start(&w.app, &d, b"unfinished").await;
    assert_eq!(finish(&w.app, &s).await.error(), (409, "Upload is incomplete".into()));
    assert_eq!(count(&w.app, "fileChunks"), 0);
    assert_eq!(chunk(&w.app, &s, 0, b"unfinished").await.status, 200);
    let owner = w.owner.clone();
    w = reopen(w, owner);
    let app = w.app.clone();
    assert_eq!(chunk(&app, &s, 0, b"unfinished").await.status, 200);
    w.app.store.write(|tx| Ok(tx.conn().execute("update fileUploads set expires_at=0", [])?)).unwrap();
    assert_eq!(finish(&app, &s).await.error(), (403, "Upload expired or unavailable".into()));
    assert_eq!(chunk(&app, &s, 0, b"unfinished").await.status, 403);
    assert_eq!(count(&w.app, "fileUploads"), 1);
    assert_eq!(count(&w.app, "fileUploadChunks"), 1);
    assert_eq!(send(&app, "POST", "/api/attachments/start", None, None, b"{}").await.status, 401);
    assert_eq!(count(&w.app, "fileUploads"), 1);
    assert_eq!(
        send(&app, "POST", "/api/attachments/start", Some(&app.token), None, b"{").await.error(),
        (400, "Invalid upload request".into())
    );
    assert_eq!(count(&w.app, "fileUploads"), 0);
    assert_eq!(count(&w.app, "fileUploadChunks"), 0);
    w.app.store.write(|tx| {
        for i in 0..102 { tx.conn().execute("insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) values(?1,'k','o',?2,?3,?4,'n','text/plain',0,'s',0)",params![format!("expired-{i}"),d,w.me,w.ws])?; }
        Ok(())
    }).unwrap();
    start(&app, &d, b"").await;
    assert_eq!(count(&app, "fileUploads"), 3);
    start(&app, &d, b"").await;
    assert_eq!(count(&app, "fileUploads"), 2);
}

#[tokio::test]
async fn eight_unfinished_owner_limit_is_serialised_and_finished_sessions_do_not_count() {
    let w = World::new("attachment-owner-limit");
    let d = doc(&w);
    let a = start_body(&d, b"");
    let responses = futures_util::future::join_all((0..10).map(|_| start_request(&w.app, &a))).await;
    assert_eq!(responses.iter().filter(|r| r.status == 200).count(), 8);
    for got in responses.iter().filter(|r| r.status != 200) {
        assert_eq!(got.error(), (429, "Too many unfinished uploads".into()));
    }
    let s = responses.iter().find(|r| r.status == 200).unwrap().json();
    assert_eq!(finish(&w.app, &s).await.status, 200);
    assert_eq!(start_request(&w.app, &a).await.status, 200);
}

// TS: hub/server/files-r2.test.ts:152,174,217, with encrypted SQLite replacing R2.
#[tokio::test]
async fn pending_reservations_compete_with_board_uploads_and_concurrent_starts() {
    let w = World::new("attachment-quota");
    let d = doc(&w);
    let seed = w.put(Table::Storage, json!({"workspaceId":w.ws,"size":crate::storage::WORKSPACE_QUOTA_BYTES-100}));
    let bytes = [1; 60];
    let a = start_body(&d, &bytes);
    let (one, two) = tokio::join!(start_request(&w.app, &a), start_request(&w.app, &a));
    let (session, refused) = if one.status == 200 { (one.json(), two) } else { (two.json(), one) };
    assert_eq!(refused.status, 413);
    assert_eq!(count(&w.app, "fileUploads"), 1);
    let board = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"name":"Quota"}));
    let url = w.ok(&w.owner, "boards:uploadUrl", json!({"boardId":board}));
    assert_eq!(send(&w.app, "POST", url.as_str().unwrap(), None, None, &[0; 41]).await.status, 413);
    assert_eq!(chunk(&w.app, &session, 0, &bytes).await.status, 200);
    assert_eq!(finish(&w.app, &session).await.status, 200, "finish skips its own reservation");
    assert_eq!(start_request(&w.app, &start_body(&d, &[0; 41])).await.status, 413);
    w.app.store.write(|tx| crate::storage::delete(tx, &seed)).unwrap();
    assert_eq!(start_request(&w.app, &a).await.status, 200);

    let w = World::new("attachment-ceiling");
    let d = doc(&w);
    w.put(Table::Storage, json!({"workspaceId":"foreign","size":crate::storage::STORAGE_CEILING_BYTES-71}));
    let s = start(&w.app, &d, &[0; 71]).await;
    assert_eq!(start_request(&w.app, &start_body(&d, b"x")).await.status, 507);
    assert_eq!(count(&w.app, "fileUploads"), 1);
    assert_eq!(chunk(&w.app, &s, 0, &[0; 71]).await.status, 200);
    assert_eq!(finish(&w.app, &s).await.status, 200);
}

// TS: hub/server/files-r2.test.ts:152,174 for a workspace moved in from today's app: the files the
// importer kept aside count once, toward its quota and the ceiling, as their `_storage` rows do there.
#[tokio::test]
async fn kept_imported_files_count_once_toward_the_quota_and_the_ceiling() {
    // A kept file as krnl-import keeps one: its row in `importedRows`, its bytes in `importedFiles`. Its
    // size stands for bytes the test does not write.
    let keep = |w: &World, workspace: &str, size: u64| {
        w.app
            .store
            .write(|tx| {
                let doc = json!({"size":size,"workspaceId":workspace}).to_string();
                tx.conn().execute("insert into importedRows(id,tbl,created,doc,workspaceId) values('kept','_storage',1,?1,?2)", params![doc, workspace])?;
                tx.conn().execute("insert into importedFiles(id,workspaceId,contentType,size,sha256,content) values('kept',?1,'image/png',?2,'',x'00')", params![workspace, size])?;
                Ok(())
            })
            .unwrap()
    };
    let w = World::new("attachment-imported-quota");
    let d = doc(&w);
    keep(&w, &w.ws, crate::storage::WORKSPACE_QUOTA_BYTES - 100);
    let s = start(&w.app, &d, &[1; 60]).await;
    assert_eq!(
        start_request(&w.app, &start_body(&d, &[2; 41])).await.error(),
        (413, "This workspace has used its 5 GB of file storage. Delete some files to upload more.".into())
    );
    assert_eq!(chunk(&w.app, &s, 0, &[1; 60]).await.status, 200);
    assert_eq!(finish(&w.app, &s).await.status, 200);
    assert_eq!(start_request(&w.app, &start_body(&d, &[3; 40])).await.status, 200);

    let w = World::new("attachment-imported-ceiling");
    let d = doc(&w);
    keep(&w, "foreign", crate::storage::STORAGE_CEILING_BYTES - 71);
    let s = start(&w.app, &d, &[0; 71]).await;
    assert_eq!(start_request(&w.app, &start_body(&d, b"x")).await.error(), (507, crate::storage::STORAGE_FULL.into()));
    assert_eq!(chunk(&w.app, &s, 0, &[0; 71]).await.status, 200);
    assert_eq!(finish(&w.app, &s).await.status, 200);
}

// TS: hub/server/files.test.ts:394-402, through a finish: attach_file's association cap refuses after
// the bytes are copied, and nothing of the file is left; the staged chunks stay for a retry.
#[tokio::test]
async fn failed_finish_rolls_back_bytes_metadata_claims_and_ops_but_keeps_staging_for_retry() {
    let w = World::new("attachment-rollback");
    let d = doc(&w);
    let s = start(&w.app, &d, b"rollback").await;
    assert_eq!(chunk(&w.app, &s, 0, b"rollback").await.status, 200);
    let mut claims = Vec::new();
    w.app
        .store
        .write(|tx| {
            for n in 0..500 {
                claims.push(tx.insert(
                    Table::DocMedia,
                    crate::functions::fields(
                        json!({"workspaceId":w.ws,"docId":d,"storageId":format!("dummy-{n}"),"name":"existing"}),
                    ),
                )?);
            }
            Ok(())
        })
        .unwrap();
    let ops = count(&w.app, "ops");
    assert_eq!(finish(&w.app, &s).await.error(), (400, "Document has too many attachments".into()));
    assert_eq!(count(&w.app, "fileChunks"), 0);
    assert_eq!(count(&w.app, "_storage"), 0);
    assert_eq!(count(&w.app, "fileUploadChunks"), 1);
    assert_eq!(count(&w.app, "docMedia"), 500);
    assert_eq!(count(&w.app, "ops"), ops);
    w.app.store.write(|tx| tx.delete(Table::DocMedia, &claims[0])).unwrap();
    assert_eq!(finish(&w.app, &s).await.status, 200);
    assert_eq!(count(&w.app, "fileChunks"), 1);
    assert_eq!(count(&w.app, "_storage"), 1);
}

// TS: hub/server/files.ts:339-351, where one transaction holds a finish. Here its bytes are copied
// one chunk per write before the write that commits them: what a finish that stopped part-way leaves
// is used by the next one, or taken back with its session when it expires, and never the bytes of a
// file that did commit.
#[tokio::test]
async fn a_finish_copies_before_it_commits_and_what_a_stopped_one_left_is_reused_or_taken_back() {
    let w = World::new("attachment-finish-copies");
    let d = doc(&w);
    let bytes: Vec<u8> = (0..2 * CHUNK + 5).map(|i| (i % 251) as u8).collect();
    let sent = |s: Value, bytes: Vec<u8>| {
        let app = w.app.clone();
        async move {
            for (n, part) in bytes.chunks(CHUNK).enumerate() {
                assert_eq!(chunk(&app, &s, n, part).await.status, 200);
            }
            s
        }
    };
    let copy = |s: &Value, n: usize| {
        let id = s["uploadId"].as_str().unwrap();
        w.app.store.write(|tx| crate::storage::copy_staged_chunk(tx, id, n)).unwrap()
    };
    // A finish that stopped after copying two of the three chunks: no file yet, and the next finish
    // copies the third and commits.
    let s = sent(start(&w.app, &d, &bytes).await, bytes.clone()).await;
    copy(&s, 0);
    copy(&s, 1);
    assert_eq!((count(&w.app, "fileChunks"), count(&w.app, "_storage")), (2, 0));
    let file = finish(&w.app, &s).await.json();
    assert_eq!(count(&w.app, "fileChunks"), 3);
    assert_eq!(send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await.body, bytes);

    // Two finishes of one session at once commit one file, and both answer with it.
    let other: Vec<u8> = bytes.iter().map(|b| b ^ 0x5a).collect();
    let s = sent(start(&w.app, &d, &other).await, other.clone()).await;
    let (one, two) = tokio::join!(finish(&w.app, &s), finish(&w.app, &s));
    assert_eq!((one.status, two.status), (200, 200));
    assert_eq!(one.json()["storageId"], two.json()["storageId"]);
    assert_eq!((count(&w.app, "_storage"), count(&w.app, "docMedia"), count(&w.app, "fileChunks")), (2, 2, 6));
    assert_eq!(send(&w.app, "GET", one.json()["url"].as_str().unwrap(), None, None, b"").await.body, other);

    // A session whose stopped finish copied a chunk expires: the next start takes the copy back with
    // it, and leaves the bytes of the sessions that finished.
    let s = sent(start(&w.app, &d, &bytes).await, bytes.clone()).await;
    copy(&s, 0);
    assert_eq!(count(&w.app, "fileChunks"), 7);
    w.app.store.write(|tx| Ok(tx.conn().execute("update fileUploads set expires_at=0", [])?)).unwrap();
    start(&w.app, &d, b"").await;
    assert_eq!((count(&w.app, "fileUploads"), count(&w.app, "fileChunks")), (1, 6));
    assert_eq!(send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await.body, bytes);
}

// A finish that fails after another finish of its session committed and the expired session was
// swept (files.ts:216 sweeps finished sessions too) takes back none of the committed file's bytes.
#[tokio::test]
async fn a_finish_that_fails_after_its_committed_session_is_swept_keeps_the_file_bytes() {
    let w = World::new("attachment-swept-finish");
    let d = doc(&w);
    let bytes: Vec<u8> = (0..2 * CHUNK + 5).map(|i| (i % 251) as u8).collect();
    let s = start(&w.app, &d, &bytes).await;
    for (n, part) in bytes.chunks(CHUNK).enumerate() {
        assert_eq!(chunk(&w.app, &s, n, part).await.status, 200);
    }
    let file = finish(&w.app, &s).await.json();
    let id = s["uploadId"].as_str().unwrap();
    for n in 0..3 {
        w.app.store.write(|tx| crate::storage::copy_staged_chunk(tx, id, n)).unwrap();
    }
    w.app.store.write(|tx| Ok(tx.conn().execute("update fileUploads set expires_at=0", [])?)).unwrap();
    w.app.store.write(super::cleanup_expired_uploads).unwrap();
    assert_eq!(count(&w.app, "fileUploads"), 0);
    for n in 0..3 {
        w.app.store.write(|tx| crate::storage::drop_copied_chunk(tx, id, n)).unwrap();
    }
    assert_eq!(count(&w.app, "fileChunks"), 3);
    assert_eq!(send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await.body, bytes);
}

// TS: hub/server/files.test.ts:410 (device/run credential checks), through the actual byte routes.
#[tokio::test]
async fn device_credentials_preserve_current_access_and_revocation() {
    let w = World::new("attachment-device");
    let d = doc(&w);
    let raw = "atlas_attachment_device";
    let key_id = w.put(Table::ApiKeys,json!({"workspaceId":w.ws,"label":"Device","tokenHash":digest(raw.as_bytes()),"hint":"test","perms":crate::access::Perms::ALL_EDIT,"createdBy":w.me,"revoked":false}));
    let agent = w.put(Table::Members,json!({"workspaceId":w.ws,"kind":"agent","name":"agent@test","role":"member","agent":{"runtime":"local","createdBy":w.me,"keyId":key_id}}));
    w.put(Table::Grants, json!({"workspaceId":w.ws,"memberId":agent,"perms":crate::access::Perms::ALL_EDIT}));
    let device_send = |method: &str, path: &str, key: Option<&str>, body: &[u8]| {
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "127.0.0.1:0")
            .header("authorization", format!("Bearer {raw}"))
            .header("x-atlas-agent", "agent@test");
        let req = if let Some(key) = key { req.header("x-atlas-upload-key", key) } else { req };
        crate::router(w.app.clone()).oneshot(req.body(Body::from(body.to_vec())).unwrap())
    };
    let res = device_send("POST", "/api/attachments/start", None, start_body(&d, b"agent").to_string().as_bytes())
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let s: Value = serde_json::from_slice(&to_bytes(res.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(device_send("PUT", &chunk_path(&s, 0), Some(key(&s)), b"agent").await.unwrap().status(), 200);
    let res = device_send("POST", &finish_path(&s), Some(key(&s)), b"").await.unwrap();
    assert_eq!(res.status(), 200);
    let file: Value = serde_json::from_slice(&to_bytes(res.into_body(), 16000).await.unwrap()).unwrap();
    assert_eq!(send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await.status, 200);
    w.patch(Table::ApiKeys, &key_id, json!({"revoked":true}));
    assert_eq!(device_send("POST", &finish_path(&s), Some(key(&s)), b"").await.unwrap().status(), 403);
    assert_eq!(send(&w.app, "GET", file["url"].as_str().unwrap(), None, None, b"").await.status, 403);
    // The MCP resolver is reused: an OAuth token that names no live connection claims nothing.
    assert_eq!(
        send(
            &w.app,
            "POST",
            "/api/attachments/start",
            Some("atlas_mcp_unknown"),
            None,
            start_body(&d, b"x").to_string().as_bytes()
        )
        .await
        .status,
        403
    );
}

// TS: hub/convex/runLevels.test.ts (canUpload): retain the device run seal and chat refusal.
#[tokio::test]
async fn run_uploads_keep_the_current_starter_seal_and_refuse_chat_runs() {
    let w = World::new("attachment-run");
    let d = doc(&w);
    let (_, starter) = w.join("starter");
    let key_id = w.put(Table::ApiKeys,json!({"workspaceId":w.ws,"label":"Device","tokenHash":digest(b"atlas_device_run"),"hint":"test","perms":crate::access::Perms::ALL_EDIT,"createdBy":w.me,"revoked":false}));
    let agent = w.put(Table::Members,json!({"workspaceId":w.ws,"kind":"agent","name":"agent@test","role":"member","agent":{"runtime":"local","createdBy":w.me,"keyId":key_id}}));
    w.put(Table::Grants, json!({"workspaceId":w.ws,"memberId":agent,"perms":crate::access::Perms::ALL_EDIT}));
    for level in ["chat", "edit"] {
        let raw = format!("atlas_run_attachment_{level}");
        let run = w.put(Table::Runs,json!({"workspaceId":w.ws,"agentId":agent,"requestedBy":starter,"starterId":starter,"accountableStarterIds":[starter],"deviceKeyId":key_id,"prompt":"Files","status":"running","heartbeatAt":crate::functions::now_ms(),"tokenHash":digest(raw.as_bytes()),"releaseHash":digest(b"release"),"heldOn":key_id,"foreignHold":true,"expiresAt":crate::functions::now_ms()+60000.0,"level":level}));
        let a = start_body(&d, b"sealed");
        let res = agent_send(&w.app, &raw, "POST", "/api/attachments/start", None, a.to_string().as_bytes()).await;
        if level == "chat" {
            assert_eq!(res.status, 403);
            continue;
        }
        assert_eq!(res.status, 200, "{}", res.json());
        let s = res.json();
        assert_eq!(agent_send(&w.app, &raw, "PUT", &chunk_path(&s, 0), Some(key(&s)), b"sealed").await.status, 200);
        w.patch(Table::Members, &starter, json!({"removed":true}));
        assert_eq!(agent_send(&w.app, &raw, "POST", &finish_path(&s), Some(key(&s)), b"").await.status, 403);
        assert_eq!(count(&w.app, "_storage"), 0);
        w.patch(Table::Members, &starter, json!({"removed":false}));
        assert_eq!(agent_send(&w.app, &raw, "POST", &finish_path(&s), Some(key(&s)), b"").await.status, 200);
        w.patch(Table::Runs, &run, json!({"status":"failed"}));
        assert_eq!(agent_send(&w.app, &raw, "POST", &finish_path(&s), Some(key(&s)), b"").await.status, 403);
    }
}

// TS: hub/server/files.test.ts:431-451, the upload half: a read-only grant cannot start an upload, a write
// grant can, and a revoked one cannot.
#[tokio::test]
async fn an_mcp_connection_starts_an_upload_with_a_write_grant_until_it_is_revoked() {
    let w = World::new("attachment-mcp-resource");
    let d = doc(&w);
    let raw = "atlas_mcp_attachment_access";
    let user = w.app.store.read(|r| Ok(r.get(Table::Members, &w.me)?.unwrap()["userId"].clone())).unwrap();
    let grant=w.put(Table::McpGrants,json!({"clientId":"test-client","workspaceId":w.ws,"memberId":w.me,"userId":user,"scope":"read","resource":"https://atlas.test/api/mcp","createdAt":crate::functions::now_ms()}));
    w.put(Table::McpTokens,json!({"grantId":grant,"kind":"access","tokenHash":digest(raw.as_bytes()),"expiresAt":crate::functions::now_ms()+60000.0,"family":"test-family"}));
    let body = start_body(&d, b"oauth").to_string();
    assert_eq!(send(&w.app, "POST", "/api/attachments/start", Some(raw), None, body.as_bytes()).await.status, 403);
    assert_eq!(count(&w.app, "fileUploads"), 0);
    w.patch(Table::McpGrants, &grant, json!({"scope":"write"}));
    assert_eq!(send(&w.app, "POST", "/api/attachments/start", Some(raw), None, body.as_bytes()).await.status, 200);
    w.patch(Table::McpGrants, &grant, json!({"revokedAt":crate::functions::now_ms()}));
    assert_eq!(send(&w.app, "POST", "/api/attachments/start", Some(raw), None, body.as_bytes()).await.status, 403);
}

/// A guest gets a file only where they may read the page it is on, and only for as long, and adds files
/// only at Edit.
#[tokio::test]
async fn a_guest_opens_and_adds_files_only_where_their_level_lets_them() {
    let mut w = World::new("attachment-guest");
    w.hosted(&["rohan", "bea"]);
    let bea = hosted_person("bea");
    let project = |name: &str| w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":name}));
    let (shown, hidden) = (project("Launch"), project("Payroll"));
    let shut = w.ok(&w.owner, "folders:create", json!({"projectId":shown,"name":"Shut"}));
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":shut,"members":[]}));
    let args = json!({"projectId":shown,"email":"bea@example.com"});
    let code = w.ok(&w.owner, "sharing:share", args)["code"].clone();
    w.ok(&bea, "users:ensure", json!({}));
    assert_eq!(w.ok(&bea, "rooms:enter", json!({"code":code}))["ok"], true);
    let me = w.ok(&bea, "workspaces:get", json!({"workspaceId":w.ws}))["me"]["_id"].clone();
    let level = |to: &str| {
        w.ok(&w.owner, "sharing:setLevel", json!({"projectId":shown,"memberId":me,"level":to}));
    };
    let page = |project: &Value, folder: &Value| {
        let doc = doc(&w);
        w.patch(Table::Docs, &doc, json!({"projectId":project}));
        if !folder.is_null() {
            w.ok(&w.owner, "folders:file", json!({"folderId":folder,"kind":"doc","id":doc}));
        }
        doc
    };
    let docs = [page(&shown, &Value::Null), page(&hidden, &Value::Null), page(&shown, &shut)];
    let bytes = b"%PDF guest";
    let (rohans, hers) = (bearer("rohan"), bearer("bea"));
    let begin = async |who: &str, doc: &str| {
        send(&w.app, "POST", "/api/attachments/start", Some(who), None, start_body(doc, bytes).to_string().as_bytes())
            .await
    };
    let put = async |who: &str, s: &Value| {
        let sent = send(&w.app, "PUT", &chunk_path(s, 0), Some(who), Some(key(s)), bytes).await;
        if sent.status != 200 {
            return sent;
        }
        send(&w.app, "POST", &finish_path(s), Some(who), Some(key(s)), b"").await
    };
    let get = async |who: &str, file: &Value| {
        send(&w.app, "GET", file["url"].as_str().unwrap(), Some(who), None, b"").await.status
    };
    let mut files = Vec::new();
    for doc in &docs {
        let file = put(&rohans, &begin(&rohans, doc).await.json()).await.json();
        assert_eq!(get(&rohans, &file).await, 200);
        files.push(file);
    }
    // At View and Comment they read the shared page's file and add none.
    for to in ["view", "comment"] {
        level(to);
        assert_eq!(begin(&hers, &docs[0]).await.status, 403, "{to}");
    }
    let read = |file: &Value| w.ok(&bea, "filesAccess:read", json!({"storageId":file["storageId"]}));
    let mine = read(&files[0]);
    assert_eq!(get(&hers, &mine).await, 200);
    let pass = |file: &Value| file["url"].as_str().unwrap().split_once("token=").unwrap().1.to_owned();
    for file in &files[1..] {
        assert_eq!(read(file), Value::Null);
        // Its address opens nothing without the link's signature, or with one from a file of theirs.
        let bare = file["url"].as_str().unwrap().replace(&pass(file), "");
        for url in [bare.clone(), bare + &pass(&mine)] {
            assert_eq!(get(&hers, &json!({ "url": url })).await, 403);
        }
    }

    level("edit");
    for doc in &docs[1..] {
        assert_eq!(begin(&hers, doc).await.status, 403);
    }
    let added = put(&hers, &begin(&hers, &docs[0]).await.json()).await;
    assert_eq!(added.status, 200);
    let half = begin(&hers, &docs[0]).await.json();
    // A link to add a picture to a board needs no sign-in, so it is checked against its owner when it is used.
    let board = w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"projectId":shown,"name":"Map"}));
    let link = || {
        let url = w.ok(&bea, "boards:uploadUrl", json!({ "boardId": board }));
        format!("/api/{}", url.as_str().unwrap().split_once("/api/").unwrap().1)
    };
    let upload = async |path: &str| send(&w.app, "POST", path, None, None, bytes).await.status;
    let (one, two, three) = (link(), link(), link());
    assert_eq!(upload(&one).await, 200);
    level("comment");
    assert_eq!(upload(&two).await, 403, "a link made at Edit outlived the level");
    level("edit");
    w.ok(&w.owner, "sharing:stop", json!({"projectId":shown,"memberId":me}));
    assert_ne!(put(&hers, &half).await.status, 200, "an upload under way outlived the sharing");
    assert_eq!(upload(&three).await, 403, "a link to add a picture outlived the sharing");
    for file in [&mine, &added.json()] {
        assert_ne!(get(&hers, file).await, 200, "a file's address outlived the sharing");
    }
    assert_eq!(get(&rohans, &files[0]).await, 200);
}
