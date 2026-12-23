//! Browser sign-in with a loopback core and an in-memory keychain.
use super::*;
use tokio::net::{TcpListener, TcpStream};

pub(super) const HEALTH: &str = r#"{"ok":true,"ready":true,"version":"test","homeAuth":"workos"}"#;

const NOW: i64 = 2_000_000_000;

fn skew(at: impl std::fmt::Display) -> String {
    format!("HTTP/1.1 401 Unauthorized\r\nx-krnl-device-clock: {at}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
}

#[tokio::test]
async fn rejects_large_clock_changes_without_sending_a_second_request() {
    let (_, homes) = homes();
    let key = DeviceKey::generate().unwrap();
    let grant = krnl_api::remote_auth::browser::random_token();
    for response in [skew(NOW - 601), skew(NOW + 601), skew(i64::MIN), skew(i64::MAX), skew("invalid")] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let request = homes.http.get(format!("http://{}/api/storage/file", listener.local_addr().unwrap()));
        homes.body_proofs.lock().unwrap().insert(format!("http://{}", listener.local_addr().unwrap()), false);
        let send = homes.send_signed_at(request, &grant, &key, NOW);
        let server = async {
            let first = answer_one(&listener, &response).await;
            assert!(first.contains(&format!("x-krnl-device-proof: {NOW}.")));
            listener.accept().await.unwrap();
        };
        tokio::select! {
            result = send => assert_eq!(result.unwrap_err().message, "Check the clock on this computer and try again."),
            () = server => panic!("retried with a time outside the ten-minute window"),
        }
    }
}

#[tokio::test]
async fn clock_corrections_up_to_ten_minutes_work_in_either_direction() {
    let (_, homes) = homes();
    let key = DeviceKey::generate().unwrap();
    let grant = krnl_api::remote_auth::browser::random_token();
    for at in [NOW - 600, NOW + 600] {
        let (origin, seen) = dashboard_answering(vec![skew(at), answer("200 OK", "{}")]).await;
        let request = homes.http.get(format!("{origin}/api/storage/file?storageId=one")).bearer_auth(&grant);
        homes.body_proofs.lock().unwrap().insert(origin.clone(), false);
        let result = homes.send_signed_at(request, &grant, &key, NOW).await.unwrap();
        assert_eq!(result.status(), 200);
        let requests = seen.await.unwrap();
        for request in &requests {
            assert!(request.starts_with("GET /api/storage/file?storageId=one "));
            assert!(request.contains(&format!("Bearer {grant}")));
        }
        assert!(requests[0].contains(&format!("x-krnl-device-proof: {NOW}.")));
        assert!(requests[1].contains(&format!("x-krnl-device-proof: {at}.")));
    }
}

#[tokio::test]
async fn cancelling_during_discovery_never_opens_the_browser() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (fake, homes) = homes();
    let signing_in = homes.sign_in(REF, &origin, "Laptop", |_| panic!("opened the browser after cancellation"));
    let health = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut bytes = [0; 4096];
        assert!(stream.read(&mut bytes).await.unwrap() > 0);
        homes.signing_in.lock().unwrap().as_ref().unwrap().notify_one();
        let _ = stream.write_all(answer("200 OK", HEALTH).as_bytes()).await;
    };
    let (result, ()) = tokio::join!(signing_in, health);
    assert_eq!(result.unwrap_err(), "Sign-in cancelled.");
    assert!(homes.signing_in.lock().unwrap().is_none());
    assert!(fake.load(REF).unwrap().is_none());
}

fn callback(url: &Url) -> Url {
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    let mut back = Url::parse(&params["redirect_uri"]).unwrap();
    back.query_pairs_mut()
        .append_pair("state", &params["state"])
        .append_pair("iss", &origin_of(url))
        .append_pair("code", &krnl_api::remote_auth::browser::random_token());
    back
}

async fn return_from_browser(url: Url) -> String {
    let mut socket = TcpStream::connect(("127.0.0.1", url.port().unwrap())).await.unwrap();
    let target = &url[url::Position::BeforePath..];
    socket.write_all(format!("GET {target} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n").as_bytes()).await.unwrap();
    let mut page = String::new();
    socket.read_to_string(&mut page).await.unwrap();
    page
}

#[tokio::test]
async fn a_failed_exchange_never_claims_success_or_leaves_a_listener_or_credential() {
    let (fake, homes) = homes();
    for status in ["503 Service Unavailable", "400 Bad Request"] {
        let (origin, served) = dashboard_answering(vec![answer("200 OK", HEALTH), answer(status, "{}")]).await;
        let (open, opened) = tokio::sync::oneshot::channel();
        let sign_in = homes.sign_in(REF, &origin, "Laptop", |url| open.send(callback(url)).is_ok());
        let browser = async {
            let url = opened.await.unwrap();
            (url.port().unwrap(), return_from_browser(url).await)
        };
        let (outcome, (port, page)) = tokio::join!(sign_in, browser);
        assert_eq!(outcome.unwrap_err(), "Sign-in did not finish. Try again in your browser.");
        assert!(served.await.unwrap()[1].starts_with("POST /api/device/token "));
        assert!(homes.signing_in.lock().unwrap().is_none());
        assert!(fake.load(REF).unwrap().is_none());
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
        assert!(page.contains("Return to KRNL OS to finish signing in"));
        assert!(!page.contains("Signed in"));
    }
}

#[tokio::test]
async fn an_occupied_port_and_a_closed_browser_leave_sign_in_ready_to_retry() {
    let (fake, homes) = homes();
    let busy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = busy.local_addr().unwrap().port();
    let grant = format!("{}{}", cloud_device::HOME_PREFIX, krnl_api::remote_auth::browser::random_token());
    let success = serde_json::json!({"grant":grant,"grant_id":"test","email":"ana@example.com"});
    let (origin, served) = dashboard_answering(vec![
        answer("200 OK", HEALTH),
        answer("200 OK", HEALTH),
        answer("200 OK", r#"{"ok":true,"ready":true,"version":"test","homeAuth":"workos","deviceProof":"v2"}"#),
        answer("200 OK", &success.to_string()),
    ])
    .await;
    let occupied = homes.sign_in_on(REF, &origin, "Laptop", port, Duration::ZERO, |_| panic!("no listener")).await;
    assert_eq!(occupied.unwrap_err(), "Could not listen for your browser on this computer. Try again.");
    assert!(homes.signing_in.lock().unwrap().is_none());
    assert!(fake.load(REF).unwrap().is_none());
    drop(busy);

    // The browser closes without a callback. Run the same deadline immediately.
    let closed = homes
        .sign_in_on(REF, &origin, "Laptop", port, Duration::ZERO, |url| {
            assert_eq!(callback(url).port(), Some(port));
            true
        })
        .await;
    assert_eq!(closed.unwrap_err(), "Sign-in did not finish. Try again in your browser.");
    assert!(homes.signing_in.lock().unwrap().is_none());
    assert!(fake.load(REF).unwrap().is_none());

    // A retry can bind that very port. Only the completed exchange saves a credential.
    let (open, opened) = tokio::sync::oneshot::channel();
    let retry =
        homes.sign_in_on(REF, &origin, "Laptop", port, Duration::from_secs(10), |url| open.send(callback(url)).is_ok());
    let browser = async { return_from_browser(opened.await.unwrap()).await };
    let (result, _) = tokio::join!(retry, browser);
    assert_eq!(result.unwrap(), "ana@example.com");
    assert!(matches!(homes.saved(REF).await.unwrap(), Some((_, Cred::Workos(saved, _))) if saved == grant));
    assert!(homes.signing_in.lock().unwrap().is_none());
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    let requests = served.await.unwrap();
    assert_eq!(requests.len(), 4);
    assert!(requests[3].to_ascii_lowercase().contains("x-krnl-device-proof: v2."));
}

#[tokio::test]
async fn saved_grants_discover_the_proof_version_before_the_first_write() {
    for v2 in [true, false] {
        let (_, homes) = homes();
        let key = DeviceKey::generate().unwrap();
        let grant = krnl_api::remote_auth::browser::random_token();
        let mut health: serde_json::Value = serde_json::from_str(HEALTH).unwrap();
        if v2 {
            health["deviceProof"] = "v2".into();
        }
        let (origin, seen) =
            dashboard_answering(vec![answer("200 OK", &health.to_string()), answer("200 OK", "{}")]).await;
        let request = homes.http.post(format!("{origin}/api/rpc")).body("{}");
        homes.send_signed_at(request, &grant, &key, NOW).await.unwrap();
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("GET /healthz "));
        let prefix = if v2 { "v2." } else { "" };
        assert!(requests[1].contains(&format!("x-krnl-device-proof: {prefix}{NOW}.")));
    }
}

#[tokio::test]
async fn offline_sign_out_survives_restart_and_only_retries_the_old_grant() {
    let (fake, homes) = homes();
    let (origin, seen) =
        dashboard_answering(vec![answer("503 Service Unavailable", "{}"), answer("200 OK", r#"{"ok":true}"#)]).await;
    let key = DeviceKey::generate().unwrap();
    let grant = format!("{}{}", cloud_device::HOME_PREFIX, krnl_api::remote_auth::browser::random_token());
    let record =
        Record { endpoint: origin.clone(), token: grant.clone(), key: Some(B64.encode(key.pkcs8())), cloud: None };
    fake.save(REF, &serde_json::to_string(&record).unwrap()).unwrap();
    homes.forget(REF, &origin).await.unwrap();
    assert!(!homes.status(REF, &origin).await.unwrap().saved);
    assert!(homes.sign_outs.retry().await);
    drop(homes);

    let restarted = RemoteHomes::with_keychain(fake.clone());
    for name in fake.0.lock().unwrap().keys() {
        assert!(check_auth_ref(name).is_err());
    }
    restarted.save(REF, &origin, TOKEN).await.unwrap();
    assert!(!restarted.sign_outs.retry().await);
    assert_eq!(fake.0.lock().unwrap().len(), 1);
    assert!(restarted.status(REF, &origin).await.unwrap().saved);
    for request in seen.await.unwrap() {
        assert!(request.starts_with("POST /api/device/signout "));
        assert!(request.contains(&format!("Bearer {grant}")));
        assert!(request.to_ascii_lowercase().contains("x-krnl-device-proof: "));
        assert!(!request.contains(TOKEN));
    }
}

#[tokio::test]
async fn a_lost_sign_out_reply_is_done_when_the_home_refuses_the_grant() {
    let (fake, homes) = homes();
    let (origin, seen) =
        dashboard_answering(vec![String::new(), answer("401 Unauthorized", r#"{"error":"unauthenticated"}"#)]).await;
    let key = DeviceKey::generate().unwrap();
    let grant = format!("{}{}", cloud_device::HOME_PREFIX, krnl_api::remote_auth::browser::random_token());
    homes.sign_outs.queue(&endpoint(&origin).unwrap(), &grant, &key).await.unwrap();
    assert!(homes.sign_outs.retry().await);
    assert!(!homes.sign_outs.retry().await);
    assert!(fake.0.lock().unwrap().is_empty());
    assert_eq!(seen.await.unwrap().len(), 2);
}

#[tokio::test]
async fn a_sign_out_older_than_any_grant_is_dropped_without_asking_the_home() {
    let (fake, homes) = homes();
    let (origin, seen) = dashboard_answering(vec![answer("503 Service Unavailable", "{}")]).await;
    let key = DeviceKey::generate().unwrap();
    let grant = format!("{}{}", cloud_device::HOME_PREFIX, krnl_api::remote_auth::browser::random_token());
    homes.sign_outs.queue_at(&endpoint(&origin).unwrap(), &grant, &key, NOW).await.unwrap();
    assert!(homes.sign_outs.retry_at(NOW + sign_outs::EXPIRES_SECS - 1).await);
    assert_eq!(fake.0.lock().unwrap().len(), 2);
    assert!(!homes.sign_outs.retry_at(NOW + sign_outs::EXPIRES_SECS).await);
    assert!(fake.0.lock().unwrap().is_empty());
    assert_eq!(seen.await.unwrap().len(), 1);
}
