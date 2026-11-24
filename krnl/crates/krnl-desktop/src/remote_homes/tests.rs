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
    for ok in [
        "/api/rpc",
        "/api/realtime-token",
        "/api/attachments/u1/chunk/0",
        "/api/storage/abc?storageId=x&token=y",
        "/healthz",
        "/realtime/v1/api/broadcast",
    ] {
        assert_eq!(origin_of(&api_url(&origin, ok).unwrap()), "https://krnl.example.com", "{ok}");
    }
    for refused in [
        "api/rpc",
        "//evil.example.com/api/rpc",
        "https://evil.example.com/api/rpc",
        "/api/../admin",
        "/api/./rpc/..",
        "/auth/sign-in",
        "/realtime/v1/websocket",
        "/api\\rpc",
        "/api/rpc#x",
        "/healthzz",
        "/",
    ] {
        assert!(api_url(&origin, refused).is_err(), "{refused} was accepted");
    }
    assert_eq!(
        socket_url(&origin, "/realtime/v1/websocket?apikey=local&vsn=2.0.0").unwrap().as_str(),
        "wss://krnl.example.com/realtime/v1/websocket?apikey=local&vsn=2.0.0"
    );
    let local = endpoint("http://127.0.0.1:9").unwrap();
    assert_eq!(socket_url(&local, "/realtime/v1/websocket").unwrap().scheme(), "ws");
    assert!(socket_url(&origin, "/api/rpc").is_err());
}

#[tokio::test]
async fn a_token_is_kept_with_its_address_and_never_handed_back() {
    let (fake, homes) = homes();
    assert_eq!(homes.status(REF).await.unwrap(), Status { saved: false, endpoint: None });
    assert!(homes.save(REF, "http://krnl.example.com", TOKEN).await.is_err(), "plain http to another host");
    assert!(homes.save(REF, "https://krnl.example.com", "short").await.is_err());
    assert!(homes.save(REF, "https://krnl.example.com", "has spaces in it, not a token").await.is_err());
    assert!(homes.save("../etc", "https://krnl.example.com", TOKEN).await.is_err());
    homes.save(REF, "https://krnl.example.com/", TOKEN).await.unwrap();
    let status = homes.status(REF).await.unwrap();
    assert_eq!(status, Status { saved: true, endpoint: Some("https://krnl.example.com".into()) });
    // What the page is told names the address, never the token.
    assert!(!serde_json::to_string(&status).unwrap().contains(TOKEN));
    assert!(fake.0.lock().unwrap()[REF].contains(TOKEN));
    homes.forget(REF).await.unwrap();
    assert!(fake.0.lock().unwrap().is_empty());
    assert!(!homes.status(REF).await.unwrap().saved);
}

/// A one-request HTTP server on loopback: answers `status` with `body` and hands back what it was sent.
async fn serve_once(status: &str, body: &str) -> (String, tokio::task::JoinHandle<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let answer = format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\nset-cookie: s=1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
    let task = tokio::spawn(async move {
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
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().parse::<usize>().unwrap())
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
        socket.write_all(answer.as_bytes()).await.unwrap();
        String::from_utf8_lossy(&seen).into_owned()
    });
    (origin, task)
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
    let answer = homes.fetch(REF, "POST", "/api/rpc", &headers, Some(&B64.encode(br#"{"calls":[]}"#))).await.unwrap();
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

    assert!(homes.fetch(REF, "POST", "/auth/sign-in", &[], None).await.is_err());
    assert!(homes.fetch(REF, "CONNECT", "/api/rpc", &[], None).await.is_err());
    assert!(homes.fetch("ref_not_saved_here", "GET", "/api/rpc", &[], None).await.is_err());
}

#[tokio::test]
async fn the_connection_test_says_what_went_wrong() {
    let (_, homes) = homes();
    assert_eq!(homes.probe("http://krnl.example.com", None, None).await.kind, Some("invalid"));

    let (origin, _server) = serve_once("200 OK", r#"{"ok":true}"#).await;
    let probe = homes.probe(&origin, None, None).await;
    assert!(probe.ok, "{probe:?}");

    let (origin, _server) = serve_once("503 Service Unavailable", r#"{"ok":false}"#).await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("starting"));

    let (origin, _server) = serve_once("200 OK", "<html>not a core</html>").await;
    assert_eq!(homes.probe(&origin, None, None).await.kind, Some("not-krnl"));

    // Nothing listens on a port just let go of.
    let free = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gone = format!("http://127.0.0.1:{}", free.local_addr().unwrap().port());
    drop(free);
    assert_eq!(homes.probe(&gone, None, None).await.kind, Some("unreachable"));

    // A saved token is only used for the address it was saved with.
    homes.save(REF, "https://krnl.example.com", TOKEN).await.unwrap();
    let probe = homes.probe(&origin, None, Some(REF)).await;
    assert_eq!(probe.kind, Some("auth"));
    assert_eq!(probe.message, "The saved token belongs to another address.");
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
    assert!(granted.iter().all(|p| p.starts_with("allow-remote-home-")));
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
