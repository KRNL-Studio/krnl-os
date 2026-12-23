use std::sync::Mutex as StdMutex;

use tauri::ipc::RuntimeCapability;
use tauri::utils::acl::capability::CapabilityFile;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;

/// The keychain, in memory.
#[derive(Default)]
struct Fake(StdMutex<HashMap<String, String>>);

impl Keychain for Fake {
    fn load(&self, auth_ref: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(auth_ref).cloned())
    }
    fn save(&self, auth_ref: &str, record: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(auth_ref.into(), record.into());
        Ok(())
    }
    fn remove(&self, auth_ref: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(auth_ref);
        Ok(())
    }
}

const REF: &str = "ref_0123456789abcdef";
const TOKEN: &str = "vps-admin-token-0123456789abcdefghij";

fn homes() -> (Arc<Fake>, RemoteHomes) {
    let fake = Arc::new(Fake::default());
    (fake.clone(), RemoteHomes::with_keychain(fake))
}

#[test]
fn addresses_are_https_origins_or_loopback_http() {
    assert_eq!(endpoint("https://krnl.example.com/").unwrap().as_str(), "https://krnl.example.com/");
    assert_eq!(origin_of(&endpoint("https://krnl.example.com:8443//").unwrap()), "https://krnl.example.com:8443");
    assert_eq!(origin_of(&endpoint("HTTPS://KRNL.Example.com").unwrap()), "https://krnl.example.com");
    for loopback in ["http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"] {
        assert!(endpoint(loopback).is_ok(), "{loopback}");
    }
    for refused in [
        "http://krnl.example.com",
        "http://10.0.0.5:8787",
        "http://127.0.0.2:8787",
        "http://localhost.example.com",
        "ftp://krnl.example.com",
        "https://admin:secret@krnl.example.com",
        "https://token@krnl.example.com",
        "https://krnl.example.com/api",
        "https://krnl.example.com/?x=1",
        "https://krnl.example.com/#here",
        "krnl.example.com",
        "",
    ] {
        assert!(endpoint(refused).is_err(), "{refused} was accepted");
    }
}

#[test]
fn only_the_apps_own_paths_are_asked_for() {
    let origin = endpoint("https://krnl.example.com").unwrap();
    for (ok, route) in [
        ("/api/rpc", Route::Rpc),
        ("/api/cloud/people", Route::CloudPeople),
        ("/api/spaces", Route::Spaces),
        ("/api/spaces/ais", Route::SpacesAis),
        ("/api/spaces/0b9f4c1e-7a52-4d0e-9c57-3f1a2b4c5d6e/rpc", Route::SpaceRpc),
        ("/api/realtime-token", Route::RealtimeToken),
        ("/api/attachments/u1/chunk/0", Route::Attachments),
        ("/api/storage/abc?storageId=x&token=y%2Bz", Route::StorageFile),
        ("/api/storage/upload?token=abc", Route::StorageUpload),
        ("/healthz", Route::Health),
        ("/api/admin/invites", Route::AdminInvites),
        ("/api/admin/invites/inv_0123456789abcdef", Route::AdminInvite),
        ("/api/admin/devices", Route::AdminDevices),
        ("/api/admin/devices/dev_0123456789abcdef", Route::AdminDevice),
    ] {
        let (url, got) = api_url(&origin, ok).unwrap();
        assert_eq!(origin_of(&url), "https://krnl.example.com", "{ok}");
        assert_eq!(got, route, "{ok}");
    }
    for refused in [
        "api/rpc",
        "//evil.example.com/api/rpc",
        "https://evil.example.com/api/rpc",
        "/api/../admin",
        "/api/./rpc/..",
        "/auth/sign-in",
        "/realtime/v1/websocket",
        // Presence's farewell has its own command, signed with the Realtime pass.
        "/realtime/v1/api/broadcast",
        "/api/mcp",
        "/api/spaces/",
        "/api/spaces/x/rpc",
        "/api/spaces/0b9f4c1e-7a52-4d0e-9c57-3f1a2b4c5d6e",
        "/api/spaces/0b9f4c1e-7a52-4d0e-9c57-3f1a2b4c5d6e/files",
        "/api/spaces/0B9F4C1E-7A52-4D0E-9C57-3F1A2B4C5D6E/rpc",
        "/api/spaces/0b9f4c1ee7a52-4d0e-9c57-3f1a2b4c5d6e/rpc",
        "/api/storage/",
        "/api\\rpc",
        "/api/rpc#x",
        "/healthzz",
        "/",
    ] {
        assert!(api_url(&origin, refused).is_err(), "{refused} was accepted");
    }
}

#[test]
fn a_path_that_could_be_read_two_ways_is_refused_before_it_is_joined() {
    let origin = endpoint("https://krnl.example.com").unwrap();
    for refused in [
        "/api/storage/%2e%2e/rpc",
        "/api/storage/%2E%2E%2Fadmin",
        "/api/storage/a%2fb",
        "/api/storage/a%5cb",
        "/api/storage/a%00b",
        "/api/storage/a\0b",
        "/api/storage/a\nb",
        "/api/storage/a\tb",
        "/api/storage/a\u{7f}b",
        "/api/storage/abc?storageId=x%00",
        "/api/storage/abc?storageId=x%0d%0aSet-Cookie:a",
        "/api/storage/abc?storageId=x%7F",
        "/api/storage/abc?x=1#frag",
        "/api/attachments/a/../../rpc",
        "/api/attachments/./x",
    ] {
        assert!(api_url(&origin, refused).is_err(), "{refused:?} was accepted");
    }
    assert!(socket_url(&origin, "/realtime/v1/websocket?vsn=2.0.0%00").is_err());
    assert!(socket_url(&origin, "/realtime/v1/websocket/../x").is_err());
    assert_eq!(
        socket_url(&origin, "/realtime/v1/websocket?apikey=local&vsn=2.0.0").unwrap().as_str(),
        "wss://krnl.example.com/realtime/v1/websocket?apikey=local&vsn=2.0.0"
    );
    let local = endpoint("http://127.0.0.1:9").unwrap();
    assert_eq!(socket_url(&local, "/realtime/v1/websocket").unwrap().scheme(), "ws");
    assert!(socket_url(&origin, "/api/rpc").is_err());
}

#[test]
fn each_route_takes_only_its_own_methods() {
    assert_eq!(Route::Rpc.methods(), ["POST"]);
    assert_eq!(Route::Spaces.methods(), ["GET"]);
    assert_eq!(Route::SpacesAis.methods(), ["GET", "POST"]);
    assert_eq!(Route::SpaceRpc.methods(), ["POST"]);
    assert_eq!(Route::RealtimeToken.methods(), ["POST"]);
    assert_eq!(Route::StorageUpload.methods(), ["POST"]);
    assert_eq!(Route::StorageFile.methods(), ["GET", "HEAD"]);
    assert_eq!(Route::Health.methods(), ["GET", "HEAD"]);
    assert_eq!(Route::Attachments.methods(), ["POST", "PUT"]);
    assert_eq!(Route::AdminInvites.methods(), ["GET", "POST"]);
    assert_eq!(Route::AdminDevices.methods(), ["GET"]);
    assert_eq!(Route::AdminInvite.methods(), ["DELETE"]);
    assert_eq!(Route::AdminDevice.methods(), ["DELETE"]);
}

const HOME: &str = "https://krnl.example.com";
const HEALTHY: &str =
    r#"{"ok":true,"ready":true,"database":"ok","ms":1,"mode":"hosted","readOnly":false,"version":"0.1.0"}"#;

#[tokio::test]
async fn a_token_is_kept_with_its_address_and_never_handed_back() {
    let (fake, homes) = homes();
    assert_eq!(homes.status(REF, HOME).await.unwrap(), Status { saved: false, endpoint: None });
    assert!(homes.save(REF, "http://krnl.example.com", TOKEN).await.is_err(), "plain http to another host");
    assert!(homes.save(REF, HOME, "short").await.is_err());
    assert!(homes.save(REF, HOME, "has spaces in it, not a token").await.is_err());
    assert!(homes.save("../etc", HOME, TOKEN).await.is_err());
    homes.save(REF, "https://krnl.example.com/", TOKEN).await.unwrap();
    let status = homes.status(REF, HOME).await.unwrap();
    assert_eq!(status, Status { saved: true, endpoint: Some(HOME.into()) });
    // What the page is told names the address, never the token.
    assert!(!serde_json::to_string(&status).unwrap().contains(TOKEN));
    assert!(fake.0.lock().unwrap()[REF].contains(TOKEN));
    homes.forget(REF, HOME).await.unwrap();
    assert!(fake.0.lock().unwrap().is_empty());
    assert!(!homes.status(REF, HOME).await.unwrap().saved);
}

#[tokio::test]
async fn every_call_names_the_address_it_expects_and_another_is_refused() {
    let (_, homes) = homes();
    homes.save(REF, HOME, TOKEN).await.unwrap();
    // The page's idea of the home's address must be the saved one.
    assert!(!homes.status(REF, "https://evil.example.com").await.unwrap().saved);
    let refused = homes.fetch(REF, "https://evil.example.com", "POST", "/api/rpc", &[], None).await.unwrap_err();
    assert_eq!(refused, "This home's saved token is for another address.");
    assert!(homes.broadcast(REF, "https://evil.example.com", TOKEN, "{}").await.is_err());
    let owner = Owner::new("main-1", "page_00000001").unwrap();
    assert!(homes.socket_open(owner, REF, "https://evil.example.com", "/realtime/v1/websocket").await.is_err());
    let probe = homes.probe("https://evil.example.com", None, Some(REF)).await;
    assert_eq!(probe.kind, Some("auth"));
    // A saved sign-in name cannot be moved to another address, though its token can be replaced.
    let moved = homes.save(REF, "https://evil.example.com", TOKEN).await.unwrap_err();
    assert_eq!(moved, "This sign-in name is already used for another address.");
    homes.save(REF, HOME, "a-replacement-token-0123456789").await.unwrap();
}

#[tokio::test]
async fn a_damaged_or_altered_keychain_record_is_never_sent() {
    let (fake, homes) = homes();
    for record in [
        "not json".to_owned(),
        serde_json::json!({ "endpoint": HOME, "token": "short" }).to_string(),
        serde_json::json!({ "endpoint": HOME, "token": "has spaces in it, so not a token" }).to_string(),
        serde_json::json!({ "endpoint": "http://evil.example.com", "token": TOKEN }).to_string(),
    ] {
        fake.0.lock().unwrap().insert(REF.into(), record.clone());
        let refused = homes.fetch(REF, HOME, "POST", "/api/rpc", &[], None).await.unwrap_err();
        assert_eq!(refused, "This home's saved sign-in is damaged. Add the token again.", "{record}");
        assert!(!homes.status(REF, HOME).await.unwrap().saved, "{record}");
    }
}

#[tokio::test]
async fn saving_and_forgetting_one_home_run_one_at_a_time() {
    let (fake, homes) = homes();
    let homes = Arc::new(homes);
    // Many saves and forgets of one home at once leave the keychain in a state one of them made, never a mix.
    let mut tasks = Vec::new();
    for n in 0..16 {
        let homes = homes.clone();
        tasks.push(tokio::spawn(async move {
            if n % 2 == 0 {
                homes.save(REF, HOME, &format!("token-number-{n:02}-0123456789")).await.unwrap();
            } else {
                homes.forget(REF, HOME).await.unwrap();
            }
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    if let Some(record) = fake.0.lock().unwrap().get(REF) {
        let record: serde_json::Value = serde_json::from_str(record).unwrap();
        assert_eq!(record["endpoint"], HOME);
        assert!(record["token"].as_str().unwrap().starts_with("token-number-"));
    }
    // And the lock is one per home.
    assert!(Arc::ptr_eq(&homes.record_lock(REF), &homes.record_lock(REF)));
    assert!(!Arc::ptr_eq(&homes.record_lock(REF), &homes.record_lock("ref_another_home")));
}

/// A one-request HTTP server on loopback: answers `status` with `body` and hands back what it was sent.
async fn serve_once(status: &str, body: &str) -> (String, tokio::task::JoinHandle<String>) {
    serve_raw(format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\nset-cookie: s=1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len())).await
}

async fn serve_raw(answer: String) -> (String, tokio::task::JoinHandle<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let task = tokio::spawn(async move { answer_one(&listener, &answer).await });
    (origin, task)
}

/// Takes one connection on `listener`, reads its request, answers `answer` and hands back what was sent.
async fn answer_one(listener: &tokio::net::TcpListener, answer: &str) -> String {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut seen = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = socket.read(&mut buf).await.unwrap();
        seen.extend_from_slice(&buf[..n]);
        let text = String::from_utf8_lossy(&seen);
        if let Some(end) = text.find("\r\n\r\n") {
            let length = text[..end]
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            if seen.len() >= end + 4 + length {
                break;
            }
        }
        if n == 0 {
            break;
        }
    }
    let _ = socket.write_all(answer.as_bytes()).await;
    String::from_utf8_lossy(&seen).into_owned()
}

#[tokio::test]
async fn a_page_can_say_nobody_asked_and_hear_that_the_workspace_sleeps() {
    let (origin, server) = serve_raw(
        "HTTP/1.1 503 Service Unavailable\r\nx-krnl-asleep: 1\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"
            .into(),
    )
    .await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let headers = [("x-krnl-background".to_owned(), "1".to_owned())];
    let answer = homes.fetch(REF, &origin, "POST", "/api/rpc", &headers, None).await.unwrap();
    assert_eq!(answer.status, 503);
    assert!(answer.headers.contains(&("x-krnl-asleep".to_owned(), "1".to_owned())));
    assert!(server.await.unwrap().to_ascii_lowercase().contains("x-krnl-background: 1"));
}

#[tokio::test]
async fn a_request_goes_to_the_saved_address_with_the_saved_token_only() {
    let (origin, server) = serve_once("200 OK", r#"{"results":[]}"#).await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let headers = vec![
        ("content-type".to_owned(), "application/json".to_owned()),
        // The local core's launch token, as a page might pass on by mistake: it must not leave.
        ("Authorization".to_owned(), "Bearer local-launch-token".to_owned()),
        ("cookie".to_owned(), "session=abc".to_owned()),
        ("x-evil".to_owned(), "1".to_owned()),
    ];
    let answer =
        homes.fetch(REF, &origin, "POST", "/api/rpc", &headers, Some(&B64.encode(br#"{"calls":[]}"#))).await.unwrap();
    assert_eq!(answer.status, 200);
    assert_eq!(B64.decode(&answer.body).unwrap(), br#"{"results":[]}"#);
    assert!(answer.headers.iter().any(|(k, v)| k == "content-type" && v == "application/json"));
    assert!(!answer.headers.iter().any(|(k, _)| k == "set-cookie"), "cookies stay out of the page");
    let seen = server.await.unwrap().to_ascii_lowercase();
    assert!(seen.starts_with("post /api/rpc http/1.1"), "{seen}");
    assert!(seen.contains(&format!("authorization: bearer {}", TOKEN.to_ascii_lowercase())), "{seen}");
    assert!(!seen.contains("local-launch-token"), "{seen}");
    assert!(!seen.contains("session=abc"), "{seen}");
    assert!(!seen.contains("x-evil"), "{seen}");
    assert!(seen.ends_with(r#"{"calls":[]}"#), "{seen}");

    assert!(homes.fetch(REF, &origin, "POST", "/auth/sign-in", &[], None).await.is_err());
    assert!(homes.fetch(REF, &origin, "CONNECT", "/api/rpc", &[], None).await.is_err());
    assert!(homes.fetch("ref_not_saved_here", &origin, "GET", "/api/rpc", &[], None).await.is_err());
    // Each route its own methods: a file is read, never written through its link, and RPC is POST only.
    let wrong = homes.fetch(REF, &origin, "DELETE", "/api/storage/abc?storageId=x", &[], None).await.unwrap_err();
    assert_eq!(wrong, "The method DELETE is not sent to this path.");
    assert!(homes.fetch(REF, &origin, "GET", "/api/rpc", &[], None).await.is_err());
    assert!(homes.fetch(REF, &origin, "PUT", "/api/storage/upload", &[], None).await.is_err());
}

#[tokio::test]
async fn sizes_are_checked_before_anything_is_decoded_or_read() {
    let (_, homes) = homes();
    // Never saved, so a body that got past the size check would fail on the record instead.
    let huge = "A".repeat(b64_len(MAX_REQUEST) + 4);
    let refused = homes.fetch(REF, HOME, "POST", "/api/rpc", &[], Some(&huge)).await.unwrap_err();
    assert_eq!(refused, "The request is too large to send.");

    // An answer that declares more than the cap is refused without reading it.
    let (origin, _server) = serve_raw(format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/octet-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        MAX_ANSWER + 1
    ))
    .await;
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let refused = homes.fetch(REF, &origin, "GET", "/api/storage/abc", &[], None).await.unwrap_err();
    assert_eq!(refused, "The answer was too large.");

    // A health answer above 64 KiB is not a KRNL OS core's.
    let padding = " ".repeat(MAX_HEALTH);
    let (origin, _server) = serve_once("200 OK", &format!("{HEALTHY}{padding}")).await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("not-krnl"));
}

#[tokio::test]
async fn the_connection_test_says_what_went_wrong() {
    let (_, homes) = homes();
    assert_eq!(homes.probe("http://krnl.example.com", None, None).await.kind, Some("invalid"));

    let (origin, _server) = serve_once("200 OK", HEALTHY).await;
    let probe = homes.probe(&origin, None, None).await;
    assert!(probe.ok, "{probe:?}");

    let (origin, _server) =
        serve_once("503 Service Unavailable", r#"{"ok":true,"ready":false,"database":"starting","version":"0.1.0"}"#)
            .await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("starting"));

    // A proxy's own 503 is not a core starting.
    let (origin, _server) = serve_once("503 Service Unavailable", "<html>bad gateway</html>").await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("server"));

    let (origin, _server) = serve_once("200 OK", "<html>not a core</html>").await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("not-krnl"));

    // Any JSON object is not enough: the fields and their types are a core's.
    for body in [
        r#"{"ok":true}"#,
        r#"{"ok":"yes","ready":true,"version":"1"}"#,
        r#"{"ok":true,"ready":true,"version":""}"#,
        "[]",
    ] {
        let (origin, _server) = serve_once("200 OK", body).await;
        assert_eq!(homes.probe(&origin, None, None).await.kind, Some("not-krnl"), "{body}");
    }

    // A redirect is not followed.
    let (origin, _server) = serve_raw(
        "HTTP/1.1 302 Found\r\nlocation: https://evil.example.com/healthz\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".into(),
    )
    .await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("server"));

    // Nothing listens on a port just let go of.
    let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gone = format!("http://127.0.0.1:{}", free.local_addr().unwrap().port());
    drop(free);
    assert_eq!(homes.probe(&gone, None, None).await.kind, Some("unreachable"));

    // A saved token is only used for the address it was saved with.
    homes.save(REF, HOME, TOKEN).await.unwrap();
    let probe = homes.probe(&origin, None, Some(REF)).await;
    assert_eq!(probe.kind, Some("auth"));
    assert_eq!(probe.message, "This home's saved token is for another address.");
}

#[tokio::test]
async fn the_whole_connection_test_has_one_deadline() {
    // A server that takes the connection and never answers.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let _held = tokio::spawn(async move {
        let mut kept = Vec::new();
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            kept.push(socket);
        }
    });
    let (_, homes) = homes();
    let began = std::time::Instant::now();
    let probe = homes.probe(&origin, Some(TOKEN), None).await;
    assert_eq!(probe.kind, Some("timeout"));
    assert!(began.elapsed() < PROBE_DEADLINE + Duration::from_secs(2), "{:?}", began.elapsed());
}

#[tokio::test]
async fn the_farewell_is_signed_with_the_realtime_pass_not_the_home_token() {
    let (origin, server) = serve_once("202 Accepted", "").await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let pass = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJl";
    let body = r#"{"messages":[{"topic":"presence:w","event":"bye","payload":{},"private":true}]}"#;
    assert!(homes.broadcast(REF, &origin, "not a pass", body).await.is_err());
    assert!(homes.broadcast(REF, &origin, pass, "not json").await.is_err());
    assert_eq!(homes.broadcast(REF, &origin, pass, body).await.unwrap(), 202);
    let seen = server.await.unwrap();
    assert!(seen.starts_with("POST /realtime/v1/api/broadcast HTTP/1.1"), "{seen}");
    assert!(seen.to_ascii_lowercase().contains(&format!("authorization: bearer {}", pass.to_ascii_lowercase())));
    assert!(!seen.contains(TOKEN), "the home's token stays out of the farewell");
    assert!(seen.ends_with(body));
}

// ----- sockets -----

/// A Realtime stand-in: accepts websockets, and for each sends `messages` then holds the connection open.
/// `gate`, when given, holds each handshake until it is let go.
async fn serve_socket(
    messages: Vec<String>,
    gate: Option<Arc<tokio::sync::Notify>>,
) -> (String, Arc<StdMutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let heard = Arc::new(StdMutex::new(Vec::new()));
    let kept = heard.clone();
    tokio::spawn(async move {
        loop {
            let (tcp, _) = listener.accept().await.unwrap();
            let messages = messages.clone();
            let gate = gate.clone();
            let heard = kept.clone();
            tokio::spawn(async move {
                if let Some(gate) = gate {
                    gate.notified().await;
                }
                let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await else { return };
                for m in messages {
                    if ws.send(Message::Text(m.into())).await.is_err() {
                        return;
                    }
                }
                while let Some(Ok(message)) = ws.next().await {
                    if let Message::Text(text) = message {
                        heard.lock().unwrap().push(text.to_string());
                    }
                }
            });
        }
    });
    (origin, heard)
}

fn owner(window: &str, page: &str) -> Owner {
    Owner::new(window, page).unwrap()
}

const WS: &str = "/realtime/v1/websocket?apikey=local&vsn=2.0.0";

#[tokio::test]
async fn a_socket_answers_only_the_page_that_opened_it() {
    let (origin, heard) = serve_socket(vec!["hello".into()], None).await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let mine = owner("main-1", "page_00000001");
    let id = homes.socket_open(mine.clone(), REF, &origin, WS).await.unwrap();

    // Another window, or this window's page after a reload, is answered as if the socket were gone.
    for other in [owner("main-2", "page_00000001"), owner("main-1", "page_00000002")] {
        assert_eq!(homes.socket_next(&other, id).await.unwrap_err(), "This connection is closed.");
        assert!(homes.socket_send(&other, id, Some("intruder".into()), None).is_err());
        homes.socket_close(&other, id);
    }
    let next = homes.socket_next(&mine, id).await.unwrap();
    assert_eq!(next.messages, [Frame { text: Some("hello".into()), binary: None }]);
    homes.socket_send(&mine, id, Some("mine".into()), None).unwrap();
    for _ in 0..50 {
        if !heard.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(*heard.lock().unwrap(), ["mine"]);
    assert!(Owner::new("main-1", "x").is_err(), "a page id is a plain id");
}

#[tokio::test]
async fn a_windows_sockets_close_when_its_page_goes() {
    let (origin, _) = serve_socket(vec![], None).await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let first = owner("main-1", "page_00000001");
    let other = owner("main-2", "page_00000001");
    let a = homes.socket_open(first.clone(), REF, &origin, WS).await.unwrap();
    let b = homes.socket_open(other.clone(), REF, &origin, WS).await.unwrap();
    assert_eq!(homes.open_count(), 2);
    // Navigation or reload (PageLoadEvent::Started) or the window closing.
    homes.close_window("main-1");
    assert!(homes.socket_next(&first, a).await.is_err());
    assert_eq!(homes.open_count(), 1);
    assert!(homes.socket_send(&other, b, Some("still here".into()), None).is_ok());

    // A new page in a window closes what an earlier page there left open.
    let c = homes.socket_open(owner("main-2", "page_00000002"), REF, &origin, WS).await.unwrap();
    assert!(homes.socket_next(&other, b).await.is_err());
    assert_eq!(homes.open_count(), 1);
    homes.socket_close(&owner("main-2", "page_00000002"), c);
    assert_eq!(homes.open_count(), 0);
}

#[tokio::test]
async fn forgetting_a_home_or_closing_a_window_cancels_an_open_still_connecting() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let (origin, _) = serve_socket(vec![], Some(gate.clone())).await;
    let (_, homes) = homes();
    let homes = Arc::new(homes);
    homes.save(REF, &origin, TOKEN).await.unwrap();

    for cancel in ["forget", "window"] {
        if cancel == "window" {
            homes.save(REF, &origin, TOKEN).await.unwrap();
        }
        let opening = {
            let homes = homes.clone();
            let origin = origin.clone();
            tokio::spawn(async move { homes.socket_open(owner("main-1", "page_00000001"), REF, &origin, WS).await })
        };
        // The place is taken while the handshake waits.
        for _ in 0..50 {
            if homes.open_count() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(homes.open_count(), 1, "{cancel}");
        if cancel == "forget" {
            homes.forget(REF, &origin).await.unwrap();
        } else {
            homes.close_window("main-1");
        }
        gate.notify_one();
        let refused = opening.await.unwrap().unwrap_err();
        assert_eq!(refused, "This connection was closed while it opened.", "{cancel}");
        assert_eq!(homes.open_count(), 0, "{cancel}");
        assert!(homes.sockets.lock().unwrap().is_empty(), "{cancel}");
    }
}

#[tokio::test]
async fn places_are_taken_before_the_handshake_so_opens_at_once_cannot_pass_the_limit() {
    let gate = Arc::new(tokio::sync::Notify::new());
    let (origin, _) = serve_socket(vec![], Some(gate.clone())).await;
    let (_, homes) = homes();
    let homes = Arc::new(homes);
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let mut opening = Vec::new();
    for _ in 0..MAX_SOCKETS + 4 {
        let homes = homes.clone();
        let origin = origin.clone();
        opening.push(tokio::spawn(async move {
            homes.socket_open(owner("main-1", "page_00000001"), REF, &origin, WS).await
        }));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(homes.open_count(), MAX_SOCKETS);
    for _ in 0..MAX_SOCKETS + 4 {
        gate.notify_one();
    }
    let mut opened = 0;
    let mut refused = 0;
    for task in opening {
        match task.await.unwrap() {
            Ok(_) => opened += 1,
            Err(message) => {
                assert_eq!(message, "Too many connections to remote homes are open.");
                refused += 1;
            }
        }
    }
    assert_eq!((opened, refused), (MAX_SOCKETS, 4));
}

#[tokio::test]
async fn what_a_socket_carries_is_bounded_by_bytes() {
    let big = "x".repeat(MAX_MESSAGE / 2 + 1024);
    let (origin, _) = serve_socket(vec![big.clone(), big.clone(), big.clone(), big.clone(), big.clone()], None).await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let me = owner("main-1", "page_00000001");
    let id = homes.socket_open(me.clone(), REF, &origin, WS).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Each answer stays within MAX_BATCH, and nothing is lost between answers.
    let mut got = 0;
    while got < 5 {
        let next = homes.socket_next(&me, id).await.unwrap();
        let size: usize = next.messages.iter().map(Frame::size).sum();
        assert!(size <= MAX_BATCH, "{size}");
        assert!(!next.messages.is_empty());
        got += next.messages.len();
    }
    assert_eq!(got, 5);

    // Sends: one message at most MAX_MESSAGE, checked before it is decoded.
    assert!(homes.socket_send(&me, id, Some("y".repeat(MAX_MESSAGE + 1)), None).is_err());
    assert!(homes.socket_send(&me, id, None, Some("A".repeat(b64_len(MAX_MESSAGE) + 4))).is_err());
    assert!(homes.socket_send(&me, id, Some("small".into()), None).is_ok());
}

#[tokio::test]
async fn a_message_above_the_limit_ends_the_connection() {
    let (origin, _) = serve_socket(vec!["z".repeat(MAX_MESSAGE + 1)], None).await;
    let (_, homes) = homes();
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let me = owner("main-1", "page_00000001");
    let id = homes.socket_open(me.clone(), REF, &origin, WS).await.unwrap();
    let next = homes.socket_next(&me, id).await.unwrap();
    assert!(next.messages.is_empty());
    assert_eq!(next.closed.map(|c| c.code), Some(1006));
    assert_eq!(homes.open_count(), 0);
}

#[test]
fn the_build_manifest_lists_every_command() {
    let build = include_str!("../../build.rs");
    for command in COMMANDS {
        assert!(build.contains(&format!("\"{command}\"")), "build.rs does not list {command}");
    }
    let main = include_str!("../main.rs");
    for command in COMMANDS {
        assert!(main.contains(&format!("remote_homes::{command}")), "main.rs does not register {command}");
    }
}

#[test]
fn the_commands_are_only_for_the_main_windows_on_the_launched_origin() {
    let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
        panic!("expected one capability");
    };
    assert!(!cap.local);
    assert_eq!(cap.windows, ["main-*"]);
    assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
    let granted: Vec<String> = cap.permissions.iter().map(|p| p.identifier().get().to_owned()).collect();
    assert_eq!(granted.len(), COMMANDS.len());
    assert!(granted.contains(&"allow-remote-home-fetch".to_owned()));
    assert!(granted.iter().all(|p| p.starts_with("allow-remote-home-") || p.starts_with("allow-cloud-")));
}

#[test]
fn every_granted_permission_is_one_the_build_made() {
    let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
        panic!("expected one capability");
    };
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("permissions/autogenerated");
    for permission in &cap.permissions {
        let id = permission.identifier().get();
        let command = id.strip_prefix("allow-").unwrap().replace('-', "_");
        let file = std::fs::read_to_string(dir.join(format!("{command}.toml")))
            .unwrap_or_else(|_| panic!("no permission file for {command}"));
        assert!(file.contains(&format!("identifier = \"{id}\"")), "{id} is not in {command}.toml");
    }
}

// ----- round 2: places before work, cancelling calls, forgetting by address -----

/// Take every place among the requests (or the probes), as calls already running would.
async fn fill(places: &Arc<Semaphore>, n: usize) -> OwnedSemaphorePermit {
    places.clone().acquire_many_owned(n as u32).await.unwrap()
}

/// Whether `task` is still waiting after a moment.
async fn still_waiting<T>(task: &tokio::task::JoinHandle<T>) -> bool {
    tokio::time::sleep(Duration::from_millis(100)).await;
    !task.is_finished()
}

#[tokio::test]
async fn a_request_takes_its_place_before_its_body_is_decoded_or_its_record_read() {
    let (_, homes) = homes();
    let homes = Arc::new(homes);
    let busy = fill(&homes.requests, MAX_REQUESTS).await;
    // Never saved, and a body that is not base64: either would fail at once if it were looked at first.
    let call = {
        let homes = homes.clone();
        tokio::spawn(async move { homes.fetch(REF, HOME, "POST", "/api/rpc", &[], Some("not base64 !")).await })
    };
    assert!(still_waiting(&call).await, "it waits for a place before anything else");
    drop(busy);
    assert_eq!(call.await.unwrap().unwrap_err(), "This home has no token saved on this device.");
}

#[tokio::test]
async fn connection_tests_run_a_few_at_a_time() {
    let (_, homes) = homes();
    let homes = Arc::new(homes);
    let busy = fill(&homes.probes, MAX_PROBES).await;
    let test = {
        let homes = homes.clone();
        tokio::spawn(async move { homes.probe("http://krnl.example.com", None, None).await })
    };
    assert!(still_waiting(&test).await, "a fourth test waits for its turn");
    drop(busy);
    assert_eq!(test.await.unwrap().kind, Some("invalid"));
}

#[tokio::test]
async fn a_cancelled_call_is_never_sent() {
    let (origin, server) = serve_once("200 OK", "{}").await;
    let (_, homes) = homes();
    let homes = Arc::new(homes);
    homes.save(REF, &origin, TOKEN).await.unwrap();
    let me = owner("main-1", "page_00000001");
    let call = |request: &'static str| {
        let homes = homes.clone();
        let origin = origin.clone();
        let me = me.clone();
        tokio::spawn(async move {
            homes.fetch_for(&me, request, REF, &origin, "POST", "/api/rpc", &[], Some(&B64.encode(b"{}"))).await
        })
    };

    // A cancel that overtakes its call: the call ends before it starts.
    homes.cancel(&me, "req_00000001");
    assert_eq!(call("req_00000001").await.unwrap().unwrap_err(), CANCELLED);
    assert_eq!(homes.flight_count(), 0);

    // Cancelled while it waits: by the page, by forgetting the home, by the page going.
    let busy = fill(&homes.requests, MAX_REQUESTS).await;
    for how in ["page", "another page", "forget", "window"] {
        if how == "forget" || how == "window" {
            homes.save(REF, &origin, TOKEN).await.unwrap();
        }
        let waiting = call("req_00000002");
        assert!(still_waiting(&waiting).await, "{how}");
        match how {
            "page" => homes.cancel(&me, "req_00000002"),
            "another page" => {
                // Another page's cancel names another call: this one waits on.
                homes.cancel(&owner("main-1", "page_00000002"), "req_00000002");
                homes.cancel(&owner("main-2", "page_00000001"), "req_00000002");
                assert!(still_waiting(&waiting).await);
                homes.cancel(&me, "req_00000002");
            }
            "forget" => homes.forget(REF, &origin).await.unwrap(),
            _ => homes.close_window("main-1"),
        }
        assert_eq!(waiting.await.unwrap().unwrap_err(), CANCELLED, "{how}");
    }
    drop(busy);
    // Nothing reached the server.
    assert!(!server.is_finished());
    homes.close_window("main-1");
    homes.close_window("main-2");
    assert_eq!(homes.flight_count(), 0);
    assert_eq!(homes.requests.available_permits(), MAX_REQUESTS);

    // A call nobody cancels is sent, and its place is given back.
    homes.save(REF, &origin, TOKEN).await.unwrap();
    assert_eq!(call("req_00000003").await.unwrap().unwrap().status, 200);
    assert!(server.await.unwrap().starts_with("POST /api/rpc"));
    assert_eq!(homes.flight_count(), 0);
    assert!(call("not a request id").await.unwrap().is_err());
}

/// A keychain whose reads wait until they are let through, so work can happen while one is read.
struct Gated {
    inner: Fake,
    reading: AtomicBool,
    open: AtomicBool,
}

impl Keychain for Gated {
    fn load(&self, auth_ref: &str) -> Result<Option<String>, String> {
        self.reading.store(true, Ordering::Release);
        while !self.open.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(5));
        }
        self.inner.load(auth_ref)
    }
    fn save(&self, auth_ref: &str, record: &str) -> Result<(), String> {
        self.inner.save(auth_ref, record)
    }
    fn remove(&self, auth_ref: &str) -> Result<(), String> {
        self.inner.remove(auth_ref)
    }
}

#[tokio::test]
async fn the_page_going_while_the_keychain_is_read_cancels_an_open() {
    let (origin, _) = serve_socket(vec![], None).await;
    let gated =
        Arc::new(Gated { inner: Fake::default(), reading: AtomicBool::new(false), open: AtomicBool::new(false) });
    let record =
        serde_json::to_string(&Record { endpoint: origin.clone(), token: TOKEN.into(), cloud: None, key: None })
            .unwrap();
    gated.inner.save(REF, &record).unwrap();
    let homes = Arc::new(RemoteHomes::with_keychain(gated.clone()));
    let opening = {
        let homes = homes.clone();
        let origin = origin.clone();
        tokio::spawn(async move { homes.socket_open(owner("main-1", "page_00000001"), REF, &origin, WS).await })
    };
    while !gated.reading.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // The page reloads while its open is still reading the keychain.
    homes.close_window("main-1");
    gated.open.store(true, Ordering::Release);
    assert_eq!(opening.await.unwrap().unwrap_err(), "This connection was closed while it opened.");
    assert_eq!(homes.open_count(), 0);
}

#[tokio::test]
async fn forgetting_names_the_address_too() {
    let (fake, homes) = homes();
    homes.save(REF, HOME, TOKEN).await.unwrap();
    let refused = homes.forget(REF, "https://evil.example.com").await.unwrap_err();
    assert_eq!(refused, "This home's saved token is for another address.");
    assert!(homes.forget(REF, "not an address").await.is_err());
    assert!(homes.status(REF, HOME).await.unwrap().saved, "a refused forget leaves the token");
    homes.forget(REF, HOME).await.unwrap();
    assert!(fake.0.lock().unwrap().is_empty());
    // A damaged record is good for nothing, and can be removed.
    fake.0.lock().unwrap().insert(REF.into(), "not json".into());
    homes.forget(REF, HOME).await.unwrap();
    assert!(fake.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn unmatched_early_cancels_are_bounded_and_never_exhaust_request_slots() {
    let (_, homes) = homes();
    let caller = owner("main-1", "page_00000001");
    for i in 0..1_500 {
        homes.cancel(&caller, &format!("req_{i:06}"));
    }
    assert!(homes.flight_count() <= MAX_EARLY_CANCELS);
    // Active request admission still works despite 1,500 unmatched cancels.
    let guard = homes.begin(&caller, "req_fresh_01", REF).expect("early cancels must not block active calls");
    drop(guard);
}

/// A hosted core in token mode with no one signed in yet, built as `krnl-serve --auth-mode token` builds one
/// (krnl-api's bin/krnl-serve.rs `serve`) and served on loopback. It stops when the handle is dropped.
struct TokenCore {
    origin: String,
    _stop: tokio::sync::oneshot::Sender<()>,
    _dir: CoreDir,
}

struct CoreDir(std::path::PathBuf);

impl Drop for CoreDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn token_core(tokens: &str) -> TokenCore {
    token_core_with(tokens, None).await
}

/// `token_core` with an admin token (`KRNL_ADMIN_TOKEN`), which may invite devices.
async fn token_core_with(tokens: &str, admin: Option<&str>) -> TokenCore {
    static N: AtomicUsize = AtomicUsize::new(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    let dir = CoreDir(std::env::temp_dir().join(format!("krnl-desktop-token-core-{}-{n}", std::process::id())));
    std::fs::create_dir_all(&dir.0).unwrap();
    let store = krnl_store::Store::open(&dir.0.join("krnl.db"), &[7u8; 32]).unwrap();
    let identity = krnl_api::Identity {
        token_identifier: format!("local|{}", store.device()),
        name: String::new(),
        email: String::new(),
    };
    let mut app = krnl_api::App::new(store, identity, None);
    app.install_remote_auth(krnl_api::remote_auth::RemoteAuth::tokens(tokens, admin).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let (port, _task) = krnl_api::serve_on_until(Arc::new(app), listener, async {
        stopped.await.ok();
    })
    .unwrap();
    TokenCore { origin: format!("http://127.0.0.1:{port}"), _stop: stop, _dir: dir }
}

/// One RPC call through the saved home, as the app makes it.
async fn call(homes: &RemoteHomes, origin: &str, kind: &str, path: &str) -> serde_json::Value {
    let body = serde_json::json!({ "calls": [{ "kind": kind, "path": path, "args": {} }] }).to_string();
    let headers = vec![("content-type".to_owned(), "application/json".to_owned())];
    let answer = homes.fetch(REF, origin, "POST", "/api/rpc", &headers, Some(&B64.encode(body))).await.unwrap();
    assert_eq!(answer.status, 200, "{answer:?}");
    serde_json::from_slice(&B64.decode(&answer.body).unwrap()).unwrap()
}

/// What a bearer gets from `/api/realtime-token` on `origin`: 401 until the person has an account there.
async fn realtime_pass(origin: &str, token: &str) -> u16 {
    let url = format!("{origin}/api/realtime-token");
    reqwest::Client::new().post(url).bearer_auth(token).send().await.unwrap().status().as_u16()
}

/// Adding a home on a brand-new server: its good token is taken before anyone has an account there, a
/// wrong one is still refused, and the test itself makes nothing on the server. The app then makes the
/// account with `users:ensure`, as it does once the home opens (hub/src/app/App.tsx).
#[tokio::test]
async fn a_fresh_token_mode_server_takes_its_good_token_on_the_first_connect() {
    let core = token_core(&format!(r#"[{{"token":"{TOKEN}","id":"owner","email":"owner@example.com"}}]"#)).await;
    let origin = core.origin.as_str();
    let (_, homes) = homes();
    // Fresh: no account for this token yet, so a realtime pass is refused. The old test asked for one.
    assert_eq!(realtime_pass(origin, TOKEN).await, 401);

    // A wrong token, and an agent-style key the server does not know, are refused.
    for wrong in ["vps-wrong-token-0123456789abcdefghij", "atlas_not_a_key_here_0123456789"] {
        let probe = homes.probe(origin, Some(wrong), None).await;
        assert_eq!((probe.ok, probe.kind), (false, Some("auth")), "{wrong}: {probe:?}");
        assert_eq!(probe.message, "The server refused this token.");
    }
    let up = homes.probe(origin, None, None).await;
    assert!(up.ok, "{up:?}");

    // The good token is taken on the first connect.
    let probe = homes.probe(origin, Some(TOKEN), None).await;
    assert!(probe.ok, "{probe:?}");
    assert_eq!(probe.message, "Connected. The server accepted this token.");
    // The test made nothing: still no account.
    assert_eq!(realtime_pass(origin, TOKEN).await, 401);

    // Saved, it is checked the same way. The app opens the home and makes the account.
    homes.save(REF, origin, TOKEN).await.unwrap();
    let saved = homes.probe(origin, None, Some(REF)).await;
    assert!(saved.ok, "{saved:?}");
    let before = call(&homes, origin, "query", "users:me").await;
    assert_eq!(before["results"][0]["value"], serde_json::Value::Null, "{before}");
    let ensured = call(&homes, origin, "mutation", "users:ensure").await;
    assert_eq!(ensured["results"][0]["status"], "success", "{ensured}");
    let me = call(&homes, origin, "query", "users:me").await;
    assert_eq!(me["results"][0]["value"]["email"], "owner@example.com", "{me}");
    assert_eq!(realtime_pass(origin, TOKEN).await, 200);
    let again = homes.probe(origin, None, Some(REF)).await;
    assert!(again.ok, "{again:?}");

    // A wrong token is still refused once the account exists.
    let probe = homes.probe(origin, Some("vps-wrong-token-0123456789abcdefghij"), None).await;
    assert_eq!(probe.kind, Some("auth"), "{probe:?}");
}

/// The token check is a core's answer: a 200 that is not one is a server problem, not a good token.
#[tokio::test]
async fn a_token_check_answer_that_is_not_a_cores_is_not_taken() {
    let (_, homes) = homes();
    let raw =
        |body: &str| format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
    for body in ["<html>ok</html>", r#"{"results":[]}"#, r#"{"results":[{"status":"error"}]}"#] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let (health, check) = (raw(HEALTHY), raw(body));
        let server = tokio::spawn(async move {
            answer_one(&listener, &health).await;
            answer_one(&listener, &check).await
        });
        let probe = homes.probe(&origin, Some(TOKEN), None).await;
        assert_eq!(probe.kind, Some("server"), "{body}: {probe:?}");
        let seen = server.await.unwrap().to_ascii_lowercase();
        assert!(seen.starts_with("post /api/rpc http/1.1"), "{seen}");
        assert!(seen.contains(&format!("authorization: bearer {}", TOKEN.to_ascii_lowercase())), "{seen}");
        assert!(seen.ends_with(&TOKEN_CHECK.to_ascii_lowercase()), "{seen}");
    }
}

const ADMIN: &str = "vps-admin-only-token-0123456789abcdefgh";

/// Only the admin routes for invites and devices, with ids as the server makes them: not the fence, not
/// any other admin route, and not an id that could be read as something else.
#[test]
fn only_the_invite_and_device_admin_routes_are_asked_for() {
    let origin = endpoint("https://krnl.example.com").unwrap();
    for refused in [
        "/api/admin/fence",
        "/api/admin/invites/",
        "/api/admin/invites/dev_0123456789abcdef",
        "/api/admin/devices/inv_0123456789abcdef",
        "/api/admin/devices/dev_0123456789abcde",
        "/api/admin/devices/dev_0123456789abcdeg",
        "/api/admin/devices/dev_0123456789abcdef/x",
        "/api/invites/redeem",
    ] {
        assert!(api_url(&origin, refused).is_err(), "{refused} was accepted");
    }
}

/// An invite the server's admin makes on `core`, for the person `make` names: its code.
async fn invite(core: &TokenCore, make: serde_json::Value) -> String {
    let answer = reqwest::Client::new()
        .post(format!("{}/api/admin/invites", core.origin))
        .bearer_auth(ADMIN)
        .header("content-type", "application/json")
        .body(make.to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(answer.status(), 200);
    let made: serde_json::Value = serde_json::from_slice(&answer.bytes().await.unwrap()).unwrap();
    made["code"].as_str().unwrap().to_owned()
}

/// Adding a home with an invite: the code is used once for this device's own token, which is kept in the
/// keychain and never handed to the page, and signs in as the person invited. An admin's device then lists
/// and revokes devices through the home, and a revoked one is refused.
#[tokio::test]
async fn an_invite_is_traded_once_for_a_device_token_kept_in_the_keychain() {
    let core = token_core_with("[]", Some(ADMIN)).await;
    let origin = core.origin.as_str();
    let (fake, homes) = homes();
    let code = invite(&core, serde_json::json!({ "email": "ana@example.com", "name": "Ana", "admin": true })).await;

    // Not a code: refused before anything is sent. A code for no invite: the server's own words.
    for bad in ["", "not-an-invite-code", "krnli1.has space", "krnli1.x"] {
        assert!(homes.redeem(REF, origin, bad, "Mac").await.is_err(), "{bad:?}");
    }
    let unknown = format!("krnli1.{}", "A".repeat(43));
    let refused = homes.redeem(REF, origin, &unknown, "Mac").await.unwrap_err();
    assert!(refused.contains("not one this server knows"), "{refused}");
    assert!(fake.0.lock().unwrap().is_empty());

    let redeemed = homes.redeem(REF, origin, &code, "Ana's Mac").await.unwrap();
    assert_eq!(redeemed, Redeemed { name: "Ana".into(), email: "ana@example.com".into(), admin: true });
    // What the page is told holds no token; the keychain holds the device's own, for this address.
    let told = serde_json::to_string(&redeemed).unwrap();
    assert!(!told.contains("krnld1.") && !told.contains("token"), "{told}");
    let record: serde_json::Value = serde_json::from_str(&fake.0.lock().unwrap()[REF]).unwrap();
    assert_eq!(record["endpoint"], origin);
    let token = record["token"].as_str().unwrap().to_owned();
    assert!(token.starts_with("krnld1.") && token != code, "{token}");

    // Used once: the same code again is refused, and the saved token is left alone.
    let again = homes.redeem("ref_another_home_01", origin, &code, "Mac").await.unwrap_err();
    assert!(again.contains("not one this server knows"), "{again}");
    // The sign-in name stays with its address.
    let moved = homes.redeem(REF, "https://other.example.com", &code, "Mac").await.unwrap_err();
    assert!(moved.contains("another address"), "{moved}");

    // The saved token connects and signs in as Ana.
    let probe = homes.probe(origin, None, Some(REF)).await;
    assert!(probe.ok, "{probe:?}");
    let ensured = call(&homes, origin, "mutation", "users:ensure").await;
    assert_eq!(ensured["results"][0]["status"], "success", "{ensured}");
    let me = call(&homes, origin, "query", "users:me").await;
    assert_eq!(me["results"][0]["value"]["email"], "ana@example.com", "{me}");

    // Ana is an admin: through the home she lists the devices and revokes her own.
    let listed = homes.fetch(REF, origin, "GET", "/api/admin/devices", &[], None).await.unwrap();
    assert_eq!(listed.status, 200);
    let listed: serde_json::Value = serde_json::from_slice(&B64.decode(&listed.body).unwrap()).unwrap();
    assert_eq!(listed["devices"][0]["device"], "Ana's Mac", "{listed}");
    let id = listed["devices"][0]["id"].as_str().unwrap();
    let path = format!("/api/admin/devices/{id}");
    assert!(homes.fetch(REF, origin, "POST", &path, &[], None).await.is_err());
    let revoked = homes.fetch(REF, origin, "DELETE", &path, &[], None).await.unwrap();
    assert_eq!(revoked.status, 200);
    let probe = homes.probe(origin, None, Some(REF)).await;
    assert_eq!((probe.ok, probe.kind), (false, Some("auth")), "{probe:?}");
}

/// A server that takes no invites (an older core, or not a token core) says so in words a person can act on.
#[tokio::test]
async fn a_server_without_invites_says_to_use_a_token() {
    let (fake, homes) = homes();
    let (origin, seen) = serve_once("404 Not Found", r#"{"error":"not_found"}"#).await;
    let code = format!("krnli1.{}", "A".repeat(43));
    let refused = homes.redeem(REF, &origin, &code, "Mac").await.unwrap_err();
    assert!(refused.contains("does not take invites"), "{refused}");
    let seen = seen.await.unwrap().to_ascii_lowercase();
    assert!(seen.starts_with("post /api/invites/redeem http/1.1"), "{seen}");
    assert!(!seen.contains("authorization:"), "{seen}");
    assert!(fake.0.lock().unwrap().is_empty());
}

// KRNL Cloud homes.

const WORKSPACE: &str = "0b9d6a52-6c1e-4d0f-9a43-7f1d2c3b4a59";

/// Signs the fake keychain in to a KRNL Cloud dashboard at `dashboard`, as `Cloud::sign_in` leaves it.
fn signed_in(fake: &Fake, dashboard: &str) {
    let key = krnl_api::cloud_device::client::DeviceKey::generate().unwrap();
    let record = serde_json::json!({
        "dashboard": dashboard,
        "grant": format!("krnlcd1.{}", "g".repeat(43)),
        "key": base64::engine::general_purpose::STANDARD.encode(key.pkcs8()),
        "grantId": "grant-1",
        "email": "alice@example.com",
    });
    fake.save(cloud::ACCOUNT_REF, &record.to_string()).unwrap();
}

fn minted(token: &str, origin: &str) -> String {
    let body = serde_json::json!({ "token": token, "expires_at": cloud_now() + 600, "origin": origin }).to_string();
    format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn cloud_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
}

fn gateway_token(fill: char) -> String {
    format!("krnlgw1.{}", fill.to_string().repeat(48))
}

#[tokio::test]
async fn the_cloud_account_is_no_homes_sign_in_name() {
    let (fake, homes) = homes();
    assert!(check_auth_ref(cloud::ACCOUNT_REF).is_err());
    assert!(homes.save(cloud::ACCOUNT_REF, "https://krnl.example.com", TOKEN).await.is_err());
    assert!(homes.save_cloud(cloud::ACCOUNT_REF, "https://a.krnlcloud.example", WORKSPACE).await.is_err());
    assert!(homes.forget(cloud::ACCOUNT_REF, "https://krnl.example.com").await.is_err());
    assert!(fake.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_cloud_home_keeps_its_workspace_and_no_token() {
    let (fake, homes) = homes();
    homes.save_cloud(REF, "https://acme.krnlcloud.example/", WORKSPACE).await.unwrap();
    let raw: serde_json::Value = serde_json::from_str(&fake.load(REF).unwrap().unwrap()).unwrap();
    assert_eq!(
        raw,
        serde_json::json!({ "endpoint": "https://acme.krnlcloud.example", "token": "", "cloud": WORKSPACE })
    );
    assert!(homes.status(REF, "https://acme.krnlcloud.example").await.unwrap().saved);

    // Not a workspace id, or an address no home can have.
    assert!(homes.save_cloud("ref_other_home_1", "https://acme.krnlcloud.example", "acme").await.is_err());
    assert!(homes.save_cloud("ref_other_home_1", "http://acme.krnlcloud.example", WORKSPACE).await.is_err());
    // A home's name keeps its address.
    assert!(homes.save_cloud(REF, "https://other.krnlcloud.example", WORKSPACE).await.is_err());

    // A token home's record from before Cloud homes still reads as one.
    fake.save(
        "ref_token_home_1",
        r#"{"endpoint":"https://krnl.example.com","token":"vps-admin-token-0123456789abcdefghij"}"#,
    )
    .unwrap();
    let (_, token) = homes.record("ref_token_home_1", "https://krnl.example.com").await.unwrap();
    assert_eq!(token, TOKEN);
    // A record with both is damaged, not read as either.
    fake.save(
        "ref_both_home_1",
        &serde_json::json!({ "endpoint": "https://krnl.example.com", "token": TOKEN, "cloud": WORKSPACE }).to_string(),
    )
    .unwrap();
    assert!(homes.record("ref_both_home_1", "https://krnl.example.com").await.unwrap_err().contains("damaged"));
}

#[tokio::test]
async fn a_cloud_home_needs_the_device_signed_in() {
    let (_, homes) = homes();
    homes.save_cloud(REF, "https://acme.krnlcloud.example", WORKSPACE).await.unwrap();
    let error = homes.record(REF, "https://acme.krnlcloud.example").await.unwrap_err();
    assert!(error.contains("Sign in to KRNL Cloud"), "{error}");
}

#[tokio::test]
async fn a_cloud_home_sends_a_workspace_token_and_fetches_a_new_one_once_when_refused() {
    let (fake, mut homes) = homes();
    let dashboard = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dashboard_origin = format!("http://127.0.0.1:{}", dashboard.local_addr().unwrap().port());
    homes.cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), dashboard_origin.clone());
    signed_in(&fake, &dashboard_origin);
    let core = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let core_origin = format!("http://127.0.0.1:{}", core.local_addr().unwrap().port());
    homes.save_cloud(REF, &core_origin, WORKSPACE).await.unwrap();

    let (first, second) = (gateway_token('a'), gateway_token('b'));
    let minting = {
        let (first, second, core_origin) = (first.clone(), second.clone(), core_origin.clone());
        tokio::spawn(async move {
            let one = answer_one(&dashboard, &minted(&first, &core_origin)).await;
            let two = answer_one(&dashboard, &minted(&second, &core_origin)).await;
            (one, two)
        })
    };
    let answering = tokio::spawn(async move {
        let refused = "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
        let one = answer_one(&core, refused).await;
        let two = answer_one(
            &core,
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
        )
        .await;
        (one, two)
    });
    let answer = homes.fetch(REF, &core_origin, "GET", "/healthz", &[], None).await.unwrap();
    assert_eq!(answer.status, 200);
    let (one, two) = answering.await.unwrap();
    assert!(one.contains(&format!("authorization: Bearer {first}")), "{one}");
    assert!(two.contains(&format!("authorization: Bearer {second}")), "{two}");
    let (asked, asked_again) = minting.await.unwrap();
    for asked in [asked, asked_again] {
        assert!(asked.starts_with(&format!("POST /api/device/workspaces/{WORKSPACE}/token ")), "{asked}");
        assert!(asked.contains("x-krnl-device-proof: "), "{asked}");
        // The grant goes to the dashboard only.
        assert!(asked.contains("authorization: Bearer krnlcd1."), "{asked}");
    }
}

#[tokio::test]
async fn a_workspace_token_goes_only_to_the_address_the_dashboard_names() {
    let (fake, mut homes) = homes();
    let (dashboard_origin, minting) =
        serve_raw(minted(&gateway_token('a'), "https://elsewhere.krnlcloud.example")).await;
    homes.cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), dashboard_origin.clone());
    signed_in(&fake, &dashboard_origin);
    homes.save_cloud(REF, "https://acme.krnlcloud.example", WORKSPACE).await.unwrap();
    let error = homes.record(REF, "https://acme.krnlcloud.example").await.unwrap_err();
    assert!(error.contains("another address"), "{error}");
    minting.await.unwrap();
}

#[tokio::test]
async fn a_device_the_dashboard_signed_out_forgets_its_grant() {
    let (fake, mut homes) = homes();
    let (dashboard_origin, minting) = serve_once("401 Unauthorized", "{}").await;
    homes.cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), dashboard_origin.clone());
    signed_in(&fake, &dashboard_origin);
    homes.save_cloud(REF, "https://acme.krnlcloud.example", WORKSPACE).await.unwrap();
    let error = homes.record(REF, "https://acme.krnlcloud.example").await.unwrap_err();
    assert!(error.contains("Sign in again"), "{error}");
    minting.await.unwrap();
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_none());
    // The home itself stays, to open again once signed in.
    assert!(fake.load(REF).unwrap().is_some());
    assert_eq!(homes.cloud.status(&(fake.clone() as Arc<dyn Keychain>)).await.unwrap(), None);
}

#[test]
fn settings_open_only_the_dashboards_own_pages() {
    let base = "https://app.krnlcloud.example";
    assert_eq!(cloud::dashboard_page(base, "dashboard", None).unwrap().as_str(), "https://app.krnlcloud.example/");
    assert_eq!(
        cloud::dashboard_page(base, "billing", Some(WORKSPACE)).unwrap().as_str(),
        format!("https://app.krnlcloud.example/workspaces/{WORKSPACE}/billing-portal")
    );
    assert!(cloud::dashboard_page(base, "billing", None).is_err());
    assert!(cloud::dashboard_page(base, "billing", Some("../logout")).is_err());
    assert!(cloud::dashboard_page(base, "logout", Some(WORKSPACE)).is_err());
    assert!(cloud::dashboard_page("http://app.krnlcloud.example", "dashboard", None).is_err());
}

const HEALTHY_CORE: &str = r#"{"ok":true,"ready":true,"version":"0.1.0"}"#;

fn answer(status: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// A KRNL Cloud dashboard on loopback that answers `answers` in turn, one per request.
async fn dashboard_answering(answers: Vec<String>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let task = tokio::spawn(async move {
        let mut seen = Vec::new();
        for answer in answers {
            seen.push(answer_one(&listener, &answer).await);
        }
        seen
    });
    (origin, task)
}

#[tokio::test]
async fn a_cloud_home_out_of_reach_or_not_running_is_not_a_sign_out() {
    let home = "https://acme.krnlcloud.example";
    let (fake, mut homes) = homes();
    homes.save_cloud(REF, home, WORKSPACE).await.unwrap();

    // KRNL Cloud does not answer (this computer is offline).
    let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gone = format!("http://127.0.0.1:{}", free.local_addr().unwrap().port());
    drop(free);
    homes.cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), gone.clone());
    signed_in(&fake, &gone);
    let probe = homes.probe(home, None, Some(REF)).await;
    assert_eq!(probe.kind, Some("unreachable"), "{probe:?}");
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_some());

    // The workspace is suspended or not running yet.
    let (dashboard, served) = dashboard_answering(vec![answer("404 Not Found", "{}")]).await;
    signed_in(&fake, &dashboard);
    let probe = homes.probe(home, None, Some(REF)).await;
    assert_eq!(probe.kind, Some("server"), "{probe:?}");
    assert!(probe.message.contains("not open now"), "{probe:?}");
    served.await.unwrap();
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_some());

    // KRNL Cloud is busy.
    let (dashboard, served) = dashboard_answering(vec![answer("503 Service Unavailable", "{}")]).await;
    signed_in(&fake, &dashboard);
    assert_eq!(homes.probe(home, None, Some(REF)).await.kind, Some("unreachable"));
    served.await.unwrap();
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_some());

    // This computer's clock is off, and stays off after the dashboard said its time: not a sign-out either.
    let clock = format!(r#"{{"error":"proof_clock","now":{}}}"#, cloud_now() + 3600);
    let (dashboard, served) =
        dashboard_answering(vec![answer("401 Unauthorized", &clock), answer("401 Unauthorized", &clock)]).await;
    signed_in(&fake, &dashboard);
    let probe = homes.probe(home, None, Some(REF)).await;
    assert_eq!(probe.kind, Some("unreachable"), "{probe:?}");
    assert!(probe.message.contains("clock"), "{probe:?}");
    served.await.unwrap();
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_some());

    // Only KRNL Cloud ending this device's sign-in asks for a sign-in.
    let (dashboard, served) = dashboard_answering(vec![answer("401 Unauthorized", "{}")]).await;
    signed_in(&fake, &dashboard);
    assert_eq!(homes.probe(home, None, Some(REF)).await.kind, Some("auth"));
    served.await.unwrap();
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_none());
}

#[tokio::test]
async fn the_connection_test_fetches_a_refused_workspace_token_again_once() {
    let (fake, mut homes) = homes();
    let core = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let core_origin = format!("http://127.0.0.1:{}", core.local_addr().unwrap().port());
    let (first, second) = (gateway_token('a'), gateway_token('b'));
    let (dashboard, minting) =
        dashboard_answering(vec![minted(&first, &core_origin), minted(&second, &core_origin)]).await;
    homes.cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), dashboard.clone());
    signed_in(&fake, &dashboard);
    homes.save_cloud(REF, &core_origin, WORKSPACE).await.unwrap();
    // The workspace restarted since the token was made: its route moved on, and the gateway refuses it.
    let answering = tokio::spawn(async move {
        let health = answer_one(&core, &answer("200 OK", HEALTHY_CORE)).await;
        let stale = answer_one(&core, &answer("401 Unauthorized", "")).await;
        let fresh = answer_one(&core, &answer("200 OK", r#"{"results":[{"status":"success","value":null}]}"#)).await;
        (health, stale, fresh)
    });
    let probe = homes.probe(&core_origin, None, Some(REF)).await;
    assert!(probe.ok, "{probe:?}");
    let (_, stale, fresh) = answering.await.unwrap();
    assert!(stale.contains(&format!("authorization: Bearer {first}")), "{stale}");
    assert!(fresh.contains(&format!("authorization: Bearer {second}")), "{fresh}");
    assert_eq!(minting.await.unwrap().len(), 2);
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_some());
}

#[tokio::test]
async fn a_new_sign_in_ends_the_one_still_waiting() {
    let (fake, _) = homes();
    let keychain: Arc<dyn Keychain> = fake.clone();
    // The dashboard answers the check made before each sign-in.
    let (dashboard, _served) =
        dashboard_answering(vec![answer("401 Unauthorized", "{}"), answer("401 Unauthorized", "{}")]).await;
    let cloud = Arc::new(cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), dashboard));
    let start = |cloud: Arc<cloud::Cloud>| {
        let keychain = keychain.clone();
        let (opened, waiting) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            cloud
                .sign_in(&keychain, "Test Mac", move |_| {
                    let _ = opened.send(());
                    true
                })
                .await
        });
        (task, waiting)
    };
    // The page reloaded while the browser step was open: the earlier sign-in still waits.
    let (first, waiting) = start(cloud.clone());
    waiting.await.unwrap();
    let (second, waiting) = start(cloud.clone());
    waiting.await.unwrap();
    assert_eq!(first.await.unwrap().unwrap_err(), "The sign-in was cancelled.");
    // The later one holds the place, and Cancel ends it.
    assert!(!second.is_finished());
    cloud.cancel();
    assert_eq!(second.await.unwrap().unwrap_err(), "The sign-in was cancelled.");
    assert!(fake.load(cloud::ACCOUNT_REF).unwrap().is_none());
}

#[test]
fn a_release_build_takes_another_dashboard_only_on_this_computer() {
    assert_eq!(cloud::dashboard_from(None, false), cloud::DEFAULT_DASHBOARD);
    assert_eq!(cloud::dashboard_from(Some("  "), true), cloud::DEFAULT_DASHBOARD);
    assert_eq!(cloud::dashboard_from(Some("https://evil.example"), false), cloud::DEFAULT_DASHBOARD);
    assert_eq!(cloud::dashboard_from(Some("http://localhost.evil.example"), false), cloud::DEFAULT_DASHBOARD);
    assert_eq!(cloud::dashboard_from(Some("http://127.0.0.1:8080"), false), "http://127.0.0.1:8080");
    assert_eq!(cloud::dashboard_from(Some("http://[::1]:8080"), false), "http://[::1]:8080");
    assert_eq!(cloud::dashboard_from(Some("https://app.staging.example"), true), "https://app.staging.example");
}

#[tokio::test]
async fn a_dashboard_that_does_not_answer_never_gets_the_browser() {
    let (fake, _) = homes();
    let keychain: Arc<dyn Keychain> = fake.clone();
    let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gone = format!("http://127.0.0.1:{}", free.local_addr().unwrap().port());
    drop(free);
    let opened = std::sync::atomic::AtomicBool::new(false);
    let cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), gone);
    let error = cloud
        .sign_in(&keychain, "Test Mac", |_| {
            opened.store(true, std::sync::atomic::Ordering::SeqCst);
            true
        })
        .await
        .unwrap_err();
    assert!(error.contains("cannot be reached"), "{error}");
    assert!(!opened.load(std::sync::atomic::Ordering::SeqCst));
    // Something that answers, but not as a KRNL Cloud dashboard, is no better.
    let (site, _served) = serve_once("200 OK", "<html>parked</html>").await;
    let cloud = cloud::Cloud::new(Arc::new(krnl_api::cloud_device::client::Direct), site);
    assert!(cloud.sign_in(&keychain, "Test Mac", |_| panic!("the browser was opened")).await.is_err());
}

#[tokio::test]
async fn the_account_as_kept_on_this_device_asks_krnl_cloud_nothing() {
    let (fake, homes) = homes();
    let keychain: Arc<dyn Keychain> = fake.clone();
    assert_eq!(homes.cloud.saved(&keychain).await.unwrap(), None);
    // Nothing listens at this dashboard: a request to it would fail.
    signed_in(&fake, "http://127.0.0.1:9");
    let account = homes.cloud.saved(&keychain).await.unwrap().unwrap();
    assert_eq!(account.email, "alice@example.com");
    assert!(account.workspaces.is_empty() && account.error.is_none());
}

#[tokio::test]
async fn a_workos_home_signs_its_file_requests_and_signs_out() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (fake, homes) = homes();
    let key = DeviceKey::generate().unwrap();
    let grant = format!("{}{}", cloud_device::HOME_PREFIX, krnl_api::remote_auth::browser::random_token());
    let record =
        Record { endpoint: origin.clone(), token: grant.clone(), key: Some(B64.encode(key.pkcs8())), cloud: None };
    fake.save(REF, &serde_json::to_string(&record).unwrap()).unwrap();
    let server = tokio::spawn(async move {
        let ok = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}";
        answer_one(&listener, &answer("200 OK", workos::HEALTH)).await;
        let file = answer_one(&listener, ok).await;
        let out = answer_one(&listener, ok).await;
        (file, out)
    });
    let path = "/api/storage/file?storageId=one";
    assert!(homes.fetch(REF, HOME, "GET", path, &[], None).await.is_err());
    assert!(homes.record(REF, &origin).await.is_err());
    let response = homes.fetch(REF, &origin, "GET", path, &[], None).await.unwrap();
    assert_eq!(response.status, 200);
    homes.forget(REF, &origin).await.unwrap();
    assert!(fake.load(REF).unwrap().is_none());
    assert!(!homes.sign_outs.retry().await);
    let (file, out) = server.await.unwrap();
    for request in [&file, &out] {
        assert!(request.contains(&format!("Bearer {grant}")));
        assert!(request.to_ascii_lowercase().contains("x-krnl-device-proof: "));
        assert!(!request.contains(&B64.encode(key.pkcs8())));
    }
    assert!(file.starts_with(&format!("GET {path} ")));
    assert!(out.starts_with("POST /api/device/signout "));
}

mod workos;

#[cfg(unix)]
#[tokio::test]
async fn remote_runners_belong_to_their_saved_home_and_stop_on_sign_out() {
    use crate::tests::Scratch;
    use std::fs;
    const OPS: &str = "https://ops.example.com";
    const STUDIO: &str = "https://studio.example.com";
    const OTHER: &str = "ref_other";
    let dir = Scratch::new("remote-runners");
    let bin = dir.path().join("krnld-stand-in");
    crate::executable::stand_in(
        &bin,
        r#"#!/bin/sh
cmd="$1"
origin="$2"
code="$3"
args="$*"
while [ "$#" -gt 0 ] && [ "$1" != --dir ]; do shift; done
d="$2"
case "$cmd" in
  homes)
    [ -f "$d/state/homes/config.json" ] || { echo '[]'; exit 0; }
    printf '[{"url":"%s","device":"studio-desktop","health":%s}]' "$(cat "$d/state/homes/config.json")" "$(cat "$d/health" 2>/dev/null || echo null)" ;;
  pair)
    echo "$args" > "$d/args"
    [ "$code" = - ] && read -r code
    [ "$code" = PAIR ] || { echo "$code" >&2; exit 1; }
    mkdir -p "$d/state/homes"
    echo "$origin" > "$d/state/homes/config.json"
    echo paired >> "$d/count" ;;
  serve)
    echo "$args" > "$d/serve"
    echo 'untrusted output' >&2
    trap 'kill $!; exit 0' TERM
    # Whole or not at all, as krnld writes it: `homes` may be reading.
    printf '{"state":"idle","pid":%s}' $$ > "$d/health.new" && mv "$d/health.new" "$d/health"
    sleep 60 & wait ;;
  *) exit 1 ;;
esac
"#,
    );
    let (fake, mut homes) = homes();
    let install = |homes: &mut RemoteHomes| {
        let runners = Arc::new(Runners::with_binary(&dir.path().join("db"), bin.clone()));
        homes.cloud.runners = Some(runners.clone());
        homes.runners = Some(runners);
    };
    install(&mut homes);
    homes.save(REF, OPS, TOKEN).await.unwrap();
    homes.save_cloud(OTHER, STUDIO, WORKSPACE).await.unwrap();
    signed_in(&fake, "http://127.0.0.1:9");
    async fn call(
        homes: &RemoteHomes,
        name: &str,
        origin: &str,
        action: RunnerAction,
        code: Option<&str>,
    ) -> Result<RunnerStatus, String> {
        homes.runner(name.to_owned(), origin.to_owned(), action, code.map(str::to_owned), Some("ws".into())).await
    }
    assert!(call(&homes, REF, STUDIO, RunnerAction::Start, Some("PAIR")).await.is_err());
    let refused = call(&homes, REF, OPS, RunnerAction::Start, Some("REFLECTED")).await.unwrap_err();
    assert!(!refused.contains("REFLECTED"));
    let folder = |name: &str| dir.path().join("remote-runners").join(hex::encode(name));
    let ops = folder(REF);
    let studio = folder(OTHER);
    let first = call(&homes, REF, OPS, RunnerAction::Status, None).await.unwrap().device.unwrap();
    let second = call(&homes, OTHER, STUDIO, RunnerAction::Status, None).await.unwrap().device.unwrap();
    assert_eq!(first, second);
    assert!(!first.contains("-desktop-"));
    for (name, origin) in [(REF, OPS), (OTHER, STUDIO)] {
        call(&homes, name, origin, RunnerAction::Start, Some("PAIR")).await.unwrap();
        let args = fs::read_to_string(folder(name).join("args")).unwrap();
        assert!(args.starts_with(&format!("pair {origin} - --computer {first} --device {first}-desktop-")));
        assert!(!args.contains("PAIR") && !args.contains("--core-socket"));
    }
    async fn wait_idle(homes: &RemoteHomes, name: &str, origin: &str) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let state = homes.runner(name.into(), origin.into(), RunnerAction::Status, None, None).await.unwrap();
                if state.state == "idle" {
                    break;
                }
                assert_eq!(state.state, "starting");
            }
        })
        .await
        .unwrap();
    }
    wait_idle(&homes, REF, OPS).await;
    wait_idle(&homes, OTHER, STUDIO).await;
    assert!(!ops.join("krnld.log").exists());
    assert!(fs::read_to_string(ops.join("serve")).unwrap().contains("--with-parent"));
    let health: serde_json::Value = serde_json::from_slice(&fs::read(ops.join("health")).unwrap()).unwrap();
    fs::write(
        ops.join("health"),
        serde_json::json!({"pid":health["pid"],"state":"error","revoked":true,"error":"untrusted"}).to_string(),
    )
    .unwrap();
    let revoked = call(&homes, REF, OPS, RunnerAction::Status, None).await.unwrap();
    assert_eq!(revoked.state, "revoked");
    assert!(revoked.error.is_none());
    assert!(call(&homes, REF, OPS, RunnerAction::Start, Some("REFLECTED")).await.is_err());
    assert_eq!(call(&homes, REF, OPS, RunnerAction::Status, None).await.unwrap().state, "revoked");
    call(&homes, REF, OPS, RunnerAction::Start, Some("PAIR")).await.unwrap();
    wait_idle(&homes, REF, OPS).await;
    assert_eq!(call(&homes, REF, OPS, RunnerAction::Stop, None).await.unwrap().state, "stopped");
    homes.stop_runners();
    install(&mut homes);
    homes.resume_runners().await;
    assert_eq!(call(&homes, REF, OPS, RunnerAction::Status, None).await.unwrap().state, "stopped");
    wait_idle(&homes, OTHER, STUDIO).await;
    call(&homes, REF, OPS, RunnerAction::Start, None).await.unwrap();
    wait_idle(&homes, REF, OPS).await;
    assert_eq!(fs::read_to_string(ops.join("count")).unwrap().lines().count(), 2);
    homes.stop_runners();
    fs::remove_file(ops.join("desktop.json")).unwrap();
    install(&mut homes);
    homes.resume_runners().await;
    assert_eq!(call(&homes, REF, OPS, RunnerAction::Status, None).await.unwrap().state, "not_installed");
    assert!(call(&homes, REF, OPS, RunnerAction::Start, None).await.is_err());
    assert!(call(&homes, REF, OPS, RunnerAction::Start, Some("REFLECTED")).await.is_err());
    assert!(call(&homes, REF, OPS, RunnerAction::Start, None).await.is_err());
    call(&homes, REF, OPS, RunnerAction::Start, Some("PAIR")).await.unwrap();
    wait_idle(&homes, REF, OPS).await;
    assert_eq!(fs::read_to_string(ops.join("count")).unwrap().lines().count(), 3);
    wait_idle(&homes, OTHER, STUDIO).await;
    let session = studio.join("state/session");
    fs::write(&session, "keep").unwrap();
    homes.cloud.sign_out(&homes.keychain).await.unwrap();
    assert!(session.exists());
    assert!(!studio.join("state/homes/config.json").exists());
    assert!(!studio.join("desktop.json").exists());
    assert!(call(&homes, OTHER, STUDIO, RunnerAction::Start, Some("PAIR")).await.is_err());
    assert_eq!(call(&homes, REF, OPS, RunnerAction::Status, None).await.unwrap().state, "idle");
    homes.forget(REF, OPS).await.unwrap();
    assert!(!ops.join("state/homes/config.json").exists());
    assert!(!ops.join("desktop.json").exists());
    assert!(call(&homes, REF, OPS, RunnerAction::Start, Some("PAIR")).await.is_err());
    assert!(!dir.path().join("krnld").exists());
}
