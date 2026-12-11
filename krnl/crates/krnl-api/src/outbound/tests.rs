//! The route table tests answer from, and the real client against TLS servers on this machine,
//! with the certificate link previews test with (functions/link_preview/fetch/tests.rs): an
//! authority and a certificate for `preview.example` made for tests alone.

use std::io::Write as _;
use std::net::{IpAddr, Ipv4Addr, Shutdown, TcpListener};
use std::thread::JoinHandle;
use std::time::Instant;

use serde_json::json;
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};

use super::*;

const HERE: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const CA: &[u8] = include_bytes!("../functions/link_preview/fetch/test-ca.pem");
const LEAF: &[u8] = include_bytes!("../functions/link_preview/fetch/test-leaf.pem");
const LEAF_KEY: &[u8] = include_bytes!("../functions/link_preview/fetch/test-leaf.key");
const SECOND: Duration = Duration::from_secs(1);

#[test]
fn request_debug_reports_only_the_path_and_lengths_for_header_values_and_body() {
    let request = Request::new("POST", "https://user-token@api.example/path?key=query-token", SECOND)
        .header("authorization", "Bearer test-token")
        .header("x-note", "é")
        .body(b"client_secret=test-value");
    let debug = format!("{request:?}");

    assert!(!debug.contains("test-token"));
    assert!(!debug.contains("user-token"));
    assert!(!debug.contains("query-token"));
    assert!(!debug.contains("é"));
    assert!(!debug.contains("body:"));
    assert!(debug.contains(r#"header_value_lengths: [("authorization", 17), ("x-note", 2)]"#));
    assert!(debug.contains("body_len: Some(24)"));
    assert!(debug.contains(r#"path: Some("/path")"#));
}

#[test]
fn response_debug_reports_status_and_length_without_the_body_or_location() {
    let response =
        Response::new(302, "body-token").with_header("location", "https://user-token@api.example/path?key=query-token");
    assert_eq!(format!("{response:?}"), "Response { status: 302, body_len: 10 }");
}

#[test]
fn the_first_route_that_starts_the_key_answers_and_every_request_is_kept() {
    let outbound = Outbound::default();
    let routes = outbound.route(
        Routes::new()
            .json("GET https://api.github.com/repositories/501", json!({ "id": 501 }))
            .on("POST https://changes.example/", |request| {
                Ok(Response::of_json(201, &json!({ "got": request.text() })))
            })
            .on("GET https://docs.google.com/", |_| Err(Failure::Timeout))
            .json("GET https://api.github.com/", json!({ "message": "the later, shorter route" })),
    );
    let get = |url: &str| outbound.send(&Request::new("GET", url, SECOND));

    let repo = get("https://api.github.com/repositories/501?page=2").unwrap();
    assert_eq!((repo.status, repo.json()), (200, Some(json!({ "id": 501 }))));
    assert_eq!(repo.header("Content-Type").as_deref(), Some("application/json"));
    assert_eq!(
        get("https://api.github.com/repositories/5").unwrap().json().unwrap()["message"],
        "the later, shorter route"
    );
    let posted = outbound
        .send(
            &Request::new("POST", "https://changes.example/api", SECOND).header("Authorization", "Bearer t").body("{}"),
        )
        .unwrap();
    assert_eq!((posted.status, posted.ok()), (201, true));
    assert_eq!(posted.json(), Some(json!({ "got": "{}" })));
    assert_eq!(get("https://docs.google.com/spreadsheets/d/x/htmlview").unwrap_err(), Failure::Timeout);
    // TS: tests/helpers/provisioning.ts:59, a request no route takes.
    assert!(matches!(get("https://elsewhere.example/").unwrap_err(), Failure::Network(_)));
    assert_eq!(
        routes.keys(),
        [
            "GET https://api.github.com/repositories/501?page=2",
            "GET https://api.github.com/repositories/5",
            "POST https://changes.example/api",
            "GET https://docs.google.com/spreadsheets/d/x/htmlview",
            "GET https://elsewhere.example/",
        ]
    );
    assert_eq!(routes.seen()[2].header_value("authorization"), Some("Bearer t"));
    assert_eq!(routes.seen()[2].text(), "{}");
}

#[test]
fn a_route_keyed_with_nothing_takes_every_request() {
    let outbound = Outbound::default();
    // fakeGitHub's answer to a path it has no route for (github.test.ts:39).
    outbound.route(Routes::new().on("", |_| Ok(Response::new(404, r#"{"message":"Not Found"}"#))));
    let answer = outbound.send(&Request::new("DELETE", "https://api.github.com/x", SECOND)).unwrap();
    assert_eq!((answer.status, answer.ok(), answer.text()), (404, false, r#"{"message":"Not Found"}"#.into()));
}

#[test]
fn routes_apply_the_network_read_limits_and_distinguish_body_failures() {
    let outbound = Outbound::default();
    let redirect = || Response::new(302, "redirect body").with_header("location", "https://elsewhere.example/");
    outbound.route(
        Routes::new()
            .on("GET https://example.com/answer", |_| Ok(Response::new(200, "abc")))
            .on("GET https://example.com/redirect", move |_| Ok(redirect()))
            .on("GET https://example.com/no-headers", |_| Err(Failure::Timeout))
            .on_body_failure("GET https://example.com/body-timeout", Response::new(200, ""), Failure::Timeout)
            .on_body_failure("GET https://example.com/skip-redirect", redirect(), Failure::Timeout)
            .on_body_failure("GET https://example.com/skip-error", Response::new(403, ""), Failure::Timeout)
            .on_body_failure(
                "GET https://example.com/declared",
                Response::new(200, "").with_header("content-length", "3"),
                Failure::Timeout,
            ),
    );
    let request = |path| Request::new("GET", &format!("https://example.com/{path}"), SECOND);
    let send = |request: Request| outbound.send_with_body_errors(&request);

    assert_eq!(send(request("answer").limit(3)).unwrap().body, b"abc");
    assert!(matches!(send(request("answer").limit(2)), Err(ResponseFailure::Body(Failure::TooLarge))));
    assert!(matches!(send(request("declared").bounded_success_body(2)), Err(ResponseFailure::Body(Failure::TooLarge))));
    assert!(matches!(send(request("no-headers")), Err(ResponseFailure::Request(Failure::Timeout))));
    assert!(matches!(send(request("body-timeout")), Err(ResponseFailure::Body(Failure::Timeout))));
    assert!(matches!(
        send(request("skip-redirect").reject_redirects()),
        Err(ResponseFailure::Request(Failure::Network(_)))
    ));
    let redirected = send(request("redirect").limit(0)).unwrap();
    assert_eq!(redirected.header("location").as_deref(), Some("https://elsewhere.example/"));
    assert!(redirected.body.is_empty());
    assert!(send(request("skip-redirect").limit(0)).unwrap().body.is_empty());
    assert!(send(request("skip-error").bounded_success_body(0)).unwrap().body.is_empty());
}

#[test]
fn the_configuration_a_test_sets_is_all_there_is() {
    let outbound = Outbound::default();
    outbound.set_env(&[("GITHUB_APP_ID", "123"), ("GITHUB_APP_SLUG", "")]);
    assert_eq!(outbound.env("GITHUB_APP_ID").as_deref(), Some("123"));
    assert_eq!(outbound.env("GITHUB_APP_SLUG").as_deref(), Some(""));
    assert_eq!(outbound.env("PATH"), None);
    outbound.set_env(&[]);
    assert_eq!(outbound.env("GITHUB_APP_ID"), None);
}

#[test]
fn an_answer_reads_as_fetch_reads_it() {
    let answer = Response::new(302, b"\xEF\xBB\xBF{\"a\":1}".to_vec())
        .with_header("Location", "https://docs.google.com/x")
        .with_header("set-cookie", "a=1")
        .with_header("Set-Cookie", "b=2");
    assert!(answer.is_redirect() && !answer.ok());
    assert_eq!(answer.header("location").as_deref(), Some("https://docs.google.com/x"));
    assert_eq!(answer.header("set-cookie").as_deref(), Some("a=1, b=2"));
    assert_eq!(answer.header("etag"), None);
    assert_eq!(answer.json(), Some(json!({ "a": 1 })));
    assert_eq!(Response::new(200, b"not json\xFF".to_vec()).text(), "not json\u{FFFD}");
    assert_eq!(Response::new(200, "not json").json(), None);
    assert!(!Response::new(304, "").is_redirect());
}

/// A TLS server on this machine with the test certificate. It reads one request, headers and
/// body, answers it with `answer` after `pause`, and gives back what it read.
fn serve(answer: Vec<u8>, pause: Duration) -> (u16, JoinHandle<Vec<u8>>) {
    serve_held(answer, pause, Duration::ZERO)
}

fn serve_held(answer: Vec<u8>, pause: Duration, hold: Duration) -> (u16, JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind((HERE, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let chain = vec![CertificateDer::from_pem_slice(LEAF).unwrap()];
    let key = PrivateKeyDer::from_pem_slice(LEAF_KEY).unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .unwrap();
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut tls = rustls::StreamOwned::new(rustls::ServerConnection::new(Arc::new(config)).unwrap(), socket);
        let got = request_of(&mut tls);
        std::thread::sleep(pause);
        let _ = tls.write_all(&answer);
        let _ = tls.flush();
        std::thread::sleep(hold);
        tls.conn.send_close_notify();
        let _ = tls.flush();
        let _ = tls.sock.shutdown(Shutdown::Write);
        got
    });
    (port, server)
}

/// What a client sent: its headers, and as much body as its content-length says.
fn request_of(socket: &mut impl std::io::Read) -> Vec<u8> {
    let (mut got, mut buf) = (Vec::new(), [0u8; 4096]);
    let ended = |got: &[u8]| {
        let end = got.windows(4).position(|w| w == b"\r\n\r\n")?;
        let head = String::from_utf8_lossy(&got[..end]).to_lowercase();
        let length = head
            .lines()
            .find_map(|l| l.strip_prefix("content-length: "))
            .map_or(0, |n| n.trim().parse::<usize>().unwrap());
        (got.len() >= end + 4 + length).then_some(())
    };
    while ended(&got).is_none() {
        match socket.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => got.extend_from_slice(&buf[..n]),
        }
    }
    got
}

fn trusting_the_test_ca() -> TlsConnector {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(CertificateDer::from_pem_slice(CA).unwrap()).unwrap();
    tls(roots)
}

/// `request` sent to the server on `port`, whatever its host resolves to, trusting `tls`.
fn sent(request: &Request, port: u16, tls: TlsConnector) -> Result<Response, Failure> {
    sent_with_body_errors(request, port, tls).map_err(ResponseFailure::into_failure)
}

fn sent_with_body_errors(request: &Request, port: u16, tls: TlsConnector) -> Result<Response, ResponseFailure> {
    run(request, async {
        let url = target(request)?;
        let tcp = TcpStream::connect((HERE, port)).await.map_err(failed)?;
        exchange(tcp, &url, request, &tls).await
    })
}

/// Route one request to a loopback TLS server without DNS. `hold` keeps a partial response open.
pub(crate) fn route_tls(
    outbound: &Outbound,
    answer: Vec<u8>,
    hold: Duration,
    timeout: Duration,
) -> JoinHandle<Vec<u8>> {
    let (port, server) = serve_held(answer, Duration::ZERO, hold);
    *outbound.fetch.write().unwrap() = Arc::new(move |request| {
        let mut request = request.clone();
        request.timeout = timeout;
        sent_with_body_errors(&request, port, trusting_the_test_ca())
    });
    server
}

#[test]
fn a_pinned_request_goes_to_the_address_it_was_given_not_the_name() {
    let (port, server) = serve(b"HTTP/1.1 204 No Content\r\ncontent-length: 0\r\n\r\n".to_vec(), Duration::ZERO);
    // preview.example is never looked up: the reserved name resolves nowhere.
    let url = format!("https://preview.example:{port}/hook");
    let through = |request: &Request| {
        run(request, async {
            let url = target(request)?;
            let tcp = connect(&url, request.connect_to).await?;
            exchange(tcp, &url, request, &trusting_the_test_ca()).await
        })
        .map_err(ResponseFailure::into_failure)
    };
    assert!(through(&Request::new("POST", &url, SECOND)).is_err(), "the name was looked up");
    let answer = through(&Request::new("POST", &url, SECOND).connect_to(HERE)).unwrap();
    assert_eq!(answer.status, 204);
    assert!(String::from_utf8_lossy(&server.join().unwrap()).starts_with("POST /hook HTTP/1.1"));
}

#[test]
fn a_request_goes_out_as_fetch_sends_it_and_its_answer_comes_back_whole() {
    let (port, server) = serve(
        b"HTTP/1.1 201 Created\r\ncontent-type: application/json\r\nx-two: a\r\nx-two: b\r\ncontent-length: 11\r\n\r\n{\"ok\":true}".to_vec(),
        Duration::ZERO,
    );
    let request = Request::new("POST", &format!("https://preview.example:{port}/api/command?x=1#not-sent"), SECOND)
        .header("Content-Type", "application/json")
        .header("user-agent", "KRNL-OS")
        .body(r#"{"command":"workspace.get"}"#);
    let answer = sent(&request, port, trusting_the_test_ca()).unwrap();
    assert_eq!(answer.status, 201);
    assert_eq!(answer.json(), Some(json!({ "ok": true })));
    assert_eq!(answer.header("x-two").as_deref(), Some("a, b"));
    let got = String::from_utf8(server.join().unwrap()).unwrap();
    assert_eq!(
        got,
        format!(
            "POST /api/command?x=1 HTTP/1.1\r\nhost: preview.example:{port}\r\ncontent-type: application/json\r\n\
             user-agent: KRNL-OS\r\naccept: */*\r\naccept-language: *\r\nsec-fetch-mode: cors\r\n\
             content-length: 27\r\n\r\n{{\"command\":\"workspace.get\"}}"
        )
    );

    // A POST with no body says so, as fetch does.
    let (port, server) = serve(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}".to_vec(), Duration::ZERO);
    let request =
        Request::new("POST", &format!("https://preview.example:{port}/app/installations/7/access_tokens"), SECOND);
    assert_eq!(sent(&request, port, trusting_the_test_ca()).unwrap().text(), "{}");
    let got = String::from_utf8(server.join().unwrap()).unwrap();
    assert!(got.ends_with("\r\nuser-agent: node\r\ncontent-length: 0\r\n\r\n"), "{got}");
}

#[test]
fn redirects_return_from_the_headers_even_when_the_body_is_oversized_or_missing() {
    let location = "https://accounts.google.com/ServiceLogin";
    for (status, body) in [(301, "bad"), (302, ""), (303, "bad"), (307, ""), (308, "bad")] {
        let (port, server) = serve(
            format!("HTTP/1.1 {status} Redirect\r\nlocation: {location}\r\ncontent-length: 3\r\n\r\n{body}")
                .into_bytes(),
            Duration::ZERO,
        );
        let request =
            Request::new("GET", &format!("https://preview.example:{port}/spreadsheets/d/x/htmlview"), SECOND).limit(1);
        let answer = sent(&request, port, trusting_the_test_ca()).unwrap();
        assert_eq!(answer.status, status);
        assert!(answer.is_redirect());
        assert_eq!(answer.header("location").as_deref(), Some(location));
        assert!(answer.body.is_empty());
        server.join().unwrap();
    }
}

#[test]
fn a_body_past_the_limit_is_a_failure_and_one_at_it_is_not() {
    let answer = b"HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\n0123456789".to_vec();
    let (port, server) = serve(answer.clone(), Duration::ZERO);
    let request = Request::new("GET", &format!("https://preview.example:{port}/"), SECOND).limit(9);
    assert_eq!(sent(&request, port, trusting_the_test_ca()).unwrap_err(), Failure::TooLarge);
    server.join().unwrap();
    let (port, server) = serve(answer, Duration::ZERO);
    let request = Request::new("GET", &format!("https://preview.example:{port}/"), SECOND).limit(10);
    assert_eq!(sent(&request, port, trusting_the_test_ca()).unwrap().text(), "0123456789");
    server.join().unwrap();
    assert_eq!(Request::new("GET", "https://x.example/", SECOND).limit, MAX_BODY);
}

#[test]
// TS: hub/server/googleSheets.test.ts:106,120. An oversized declaration wins before any body arrives.
fn bounded_success_rejects_the_declaration_before_reading_and_skips_error_bodies() {
    for status in [200, 302, 403] {
        // The server sends a declaration and closes before delivering any of the promised body.
        let answer = format!("HTTP/1.1 {status} Status\r\ncontent-length: 1000\r\n\r\n");
        let (port, server) = serve(answer.into_bytes(), Duration::ZERO);
        let request = Request::new("GET", &format!("https://preview.example:{port}/"), SECOND).bounded_success_body(10);
        let answer = sent(&request, port, trusting_the_test_ca());
        if status == 200 {
            assert_eq!(answer.unwrap_err(), Failure::TooLarge);
        } else {
            let answer = answer.unwrap();
            assert_eq!(answer.status, status);
            assert!(answer.body.is_empty());
        }
        server.join().unwrap();
    }
}

// TS: hub/server/googleSheets.test.ts:106. Count the bytes the fetch reader receives after decoding.
#[test]
fn bounded_success_caps_decoded_bytes() {
    let plain = vec![b'x'; 4096];
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder.write_all(&plain).unwrap();
    let encoded = encoder.finish().unwrap();
    let mut answer =
        format!("HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: {}\r\n\r\n", encoded.len()).into_bytes();
    answer.extend_from_slice(&encoded);
    for limit in [plain.len() - 1, plain.len()] {
        let (port, server) = serve(answer.clone(), Duration::ZERO);
        let request =
            Request::new("GET", &format!("https://preview.example:{port}/"), SECOND).bounded_success_body(limit);
        let answer = sent(&request, port, trusting_the_test_ca());
        assert!(encoded.len() < limit);
        if limit < plain.len() {
            assert_eq!(answer.unwrap_err(), Failure::TooLarge);
        } else {
            assert_eq!(answer.unwrap().body, plain);
        }
        let headers = String::from_utf8(server.join().unwrap()).unwrap();
        assert!(headers.contains("\r\naccept-encoding: br, gzip, deflate\r\n"));
    }
}

#[test]
fn a_bounded_read_finishes_when_the_innermost_decoder_ends() {
    let plain = b"valid decoded data";
    let mut deflate = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    deflate.write_all(plain).unwrap();
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(&deflate.finish().unwrap()).unwrap();
    let wire = gzip.finish().unwrap();
    // The server never sends the extra byte it declared.
    let mut answer =
        format!("HTTP/1.1 200 OK\r\ncontent-encoding: deflate, gzip\r\ncontent-length: {}\r\n\r\n", wire.len() + 1)
            .into_bytes();
    answer.extend_from_slice(&wire);
    let (port, server) = serve(answer, Duration::ZERO);
    let request = Request::new("GET", &format!("https://preview.example:{port}/"), SECOND).bounded_success_body(128);
    assert_eq!(sent(&request, port, trusting_the_test_ca()).unwrap().body, plain);
    server.join().unwrap();
}

#[test]
fn an_answer_too_slow_to_come_is_a_timeout() {
    let (port, server) = serve(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}".to_vec(), Duration::from_millis(1500));
    let request = Request::new("GET", &format!("https://preview.example:{port}/"), Duration::from_millis(300));
    let started = Instant::now();
    assert_eq!(sent(&request, port, trusting_the_test_ca()).unwrap_err(), Failure::Timeout);
    assert!(started.elapsed() < Duration::from_millis(1200), "{:?}", started.elapsed());
    server.join().unwrap();
}

#[test]
fn only_https_to_a_certificate_mozilla_trusts_is_sent() {
    // The test authority is not one of Mozilla's roots.
    let (port, server) = serve(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n".to_vec(), Duration::ZERO);
    let request = Request::new("GET", &format!("https://preview.example:{port}/"), SECOND);
    assert!(matches!(sent(&request, port, TLS.clone()), Err(Failure::Network(_))));
    drop(server);
    // Nor a certificate for another name.
    let (port, server) = serve(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n".to_vec(), Duration::ZERO);
    let request = Request::new("GET", &format!("https://other.example:{port}/"), SECOND);
    assert!(matches!(sent(&request, port, trusting_the_test_ca()), Err(Failure::Network(_))));
    drop(server);
    for url in ["http://preview.example/", "not a url"] {
        assert!(
            matches!(Outbound::default().send(&Request::new("GET", url, SECOND)), Err(Failure::Network(_))),
            "{url}"
        );
    }
}

#[test]
fn a_refused_target_does_not_include_the_url_in_its_error() {
    let client = Outbound::default();
    for url in ["http://user-token@preview.example/?query-token", "https://user-token@[bad]/?query-token"] {
        let err = client.send(&Request::new("GET", url, SECOND)).unwrap_err();
        let debug = format!("{err:?}");
        assert!(!debug.contains("user-token") && !debug.contains("query-token"), "{debug}");
    }
}
