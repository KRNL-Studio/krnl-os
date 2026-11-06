//! The fetch against servers on this machine. `fetch_cases.json` holds responses and what today's
//! code makes of each (tools/link-preview-fetch-cases.mjs runs today's fetch with undici on them).
//!
//! test-ca.pem, test-leaf.pem and test-leaf.key are a certificate authority and a certificate for
//! `preview.example` made for these tests alone (openssl, P-256, valid to 2126). Nothing trusts them
//! but the tests that ask to.

use std::io::{Read as _, Write as _};
use std::net::{IpAddr, Shutdown, TcpListener, TcpStream as StdStream};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};

use super::*;

const HERE: IpAddr = IpAddr::V4(std::net::Ipv4Addr::LOCALHOST);
const CA: &[u8] = include_bytes!("test-ca.pem");
const LEAF: &[u8] = include_bytes!("test-leaf.pem");
const LEAF_KEY: &[u8] = include_bytes!("test-leaf.key");

/// A server on this machine that answers one request with `answer`, then closes. It gives back the
/// request it read.
fn serve(answer: Vec<u8>) -> (u16, JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind((HERE, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let got = request_of(&mut socket);
        // The client may have stopped reading, which is no failure of the server's.
        let _ = socket.write_all(&answer);
        let _ = socket.shutdown(Shutdown::Write);
        got
    });
    (port, server)
}

/// What a client sent, up to the end of its headers.
fn request_of(socket: &mut impl std::io::Read) -> Vec<u8> {
    let (mut got, mut buf) = (Vec::new(), [0u8; 4096]);
    while !contains(&got, b"\r\n\r\n") {
        match socket.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => got.extend_from_slice(&buf[..n]),
        }
    }
    got
}

fn at(port: u16) -> Url {
    Url::parse(&format!("http://preview.example:{port}/")).unwrap()
}

fn fetched(url: &Url) -> anyhow::Result<String> {
    run(read(url, HERE, TIME, &TLS)).map(|body| text(&body))
}

#[derive(Deserialize)]
struct Cases {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    response: String,
    page: Option<Page>,
    error: Option<String>,
}

#[derive(Deserialize, PartialEq, Debug)]
struct Page {
    length: usize,
    head: String,
    sha256: String,
}

fn page_of(html: &str) -> Page {
    Page {
        length: html.encode_utf16().count(),
        head: html.chars().take(80).collect(),
        sha256: hex::encode(Sha256::digest(html.as_bytes())),
    }
}

/// The one response read otherwise than today: undici decodes zstd, which it never asks for, and the
/// port reads such a body as it came (`decoding`).
const NOT_THE_SAME: &[&str] = &["zstd"];

#[test]
fn each_response_is_read_or_refused_as_today() {
    let cases: Cases = serde_json::from_str(include_str!("../fetch_cases.json")).unwrap();
    assert_eq!(cases.cases.len(), 60);
    let mut wrong = Vec::new();
    for case in &cases.cases {
        let answer = base64::engine::general_purpose::STANDARD.decode(&case.response).unwrap();
        let (port, server) = serve(answer);
        let got = fetched(&at(port));
        server.join().unwrap();
        let same = match (&got, &case.page, &case.error) {
            (Ok(html), Some(page), None) => page_of(html) == *page,
            (Err(_), None, Some(error)) => error == "No page preview available",
            _ => false,
        };
        if same == NOT_THE_SAME.contains(&case.name.as_str()) {
            wrong.push(format!(
                "{}: {:?}, today {:?}",
                case.name,
                got.map(|h| page_of(&h)),
                case.page.as_ref().ok_or(&case.error)
            ));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn the_request_is_the_one_undici_sends_to_the_address_checked() {
    let (port, server) = serve(b"HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 2\r\n\r\nhi".to_vec());
    // preview.example resolves nowhere: the fetch goes to the address it is given, without a lookup.
    let url = Url::parse(&format!("http://preview.example:{port}/p/a%20b?q=1&r=|^{{}}#part")).unwrap();
    assert_eq!(fetched(&url).unwrap(), "hi");
    let request = String::from_utf8(server.join().unwrap()).unwrap();
    // As undici 7.29.1 on Node 24.19 sent it for the same call.
    assert_eq!(
        request,
        format!(
            "GET /p/a%20b?q=1&r=|^{{}} HTTP/1.1\r\nhost: preview.example:{port}\r\nconnection: keep-alive\r\naccept: text/html\r\n\
             user-agent: AtlasLinkPreview/1.0\r\naccept-language: *\r\nsec-fetch-mode: cors\r\naccept-encoding: gzip, deflate\r\n\r\n"
        )
    );
}

/// A TLS server on this machine with the test certificate, answering one request with a page.
fn serve_tls() -> (u16, JoinHandle<Vec<u8>>) {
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
        let _ = tls.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 6\r\n\r\nsealed");
        let _ = tls.flush();
        tls.conn.send_close_notify();
        let _ = tls.flush();
        got
    });
    (port, server)
}

fn trusting_the_test_ca() -> TlsConnector {
    let mut roots = rustls::RootCertStore::empty();
    roots.add(CertificateDer::from_pem_slice(CA).unwrap()).unwrap();
    tls(roots)
}

#[test]
fn https_checks_the_certificate_and_asks_for_brotli_too() {
    let (port, server) = serve_tls();
    let url = Url::parse(&format!("https://preview.example.:{port}/")).unwrap();
    let body = run(read(&url, HERE, TIME, &trusting_the_test_ca())).unwrap();
    assert_eq!(text(&body), "sealed");
    let request = String::from_utf8(server.join().unwrap()).unwrap();
    assert!(request.starts_with(&format!("GET / HTTP/1.1\r\nhost: preview.example.:{port}\r\n")), "{request}");
    assert!(request.ends_with("\r\naccept-encoding: br, gzip, deflate\r\n\r\n"), "{request}");

    // A certificate for another name, or from an authority Mozilla's roots do not hold, is refused.
    let (port, server) = serve_tls();
    let other = Url::parse(&format!("https://other.example:{port}/")).unwrap();
    assert!(run(read(&other, HERE, TIME, &trusting_the_test_ca())).is_err());
    drop(server);
    let (port, server) = serve_tls();
    let url = Url::parse(&format!("https://preview.example:{port}/")).unwrap();
    assert!(run(read(&url, HERE, TIME, &TLS)).is_err());
    drop(server);
}

#[test]
fn a_page_has_five_seconds_to_arrive_however_far_it_got() {
    // Nothing at all, and headers with a body that never comes.
    for answer in [&b""[..], b"HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 10\r\n\r\nhal"] {
        let listener = TcpListener::bind((HERE, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let answer = answer.to_vec();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            request_of(&mut socket);
            socket.write_all(&answer).unwrap();
            std::thread::sleep(Duration::from_millis(1500));
            drop(socket);
        });
        let started = Instant::now();
        assert!(run(read(&at(port), HERE, Duration::from_millis(300), &TLS)).is_err());
        assert!(started.elapsed() < Duration::from_millis(1200), "{:?}", started.elapsed());
        server.join().unwrap();
    }
    assert_eq!(TIME, Duration::from_secs(5));
}

#[test]
fn a_page_is_read_to_512_000_bytes_and_no_further() {
    let body = |size: usize| (0..size).map(|i| b'a' + (i % 26) as u8).collect::<Vec<u8>>();
    let answer = |size: usize| {
        let mut a =
            format!("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {size}\r\n\r\n").into_bytes();
        a.extend(body(size));
        a
    };
    let (port, server) = serve(answer(MAX_HTML));
    assert_eq!(fetched(&at(port)).unwrap().as_bytes(), body(MAX_HTML));
    server.join().unwrap();

    // One byte more, and the piece that carries it is dropped with the rest.
    let (port, server) = serve(answer(MAX_HTML + 1));
    let html = fetched(&at(port)).unwrap();
    assert!(html.len() < MAX_HTML, "{}", html.len());
    assert!(body(MAX_HTML).starts_with(html.as_bytes()));
    server.join().unwrap();
}

#[test]
fn only_a_name_whose_every_address_is_public_is_fetched() {
    for link in ["http://127.0.0.1/", "http://10.0.0.1/", "https://192.168.1.1/", "http://169.254.169.254/latest"] {
        let refused = page(&Url::parse(link).unwrap()).unwrap_err();
        assert_eq!(refused.to_string(), "Link does not resolve to a public address", "{link}");
    }
    let refused = page(&Url::parse("http://nothing.invalid/").unwrap()).unwrap_err();
    assert_eq!(refused.to_string(), "getaddrinfo ENOTFOUND nothing.invalid");
}

#[test]
fn a_response_names_five_codings_at_most_and_unknown_ones_leave_it_as_it_came() {
    assert_eq!(decoding(b"gzip, br").unwrap().0.len(), 2);
    assert_eq!(decoding(b"gzip,gzip,gzip,gzip,gzip").unwrap().0.len(), 5);
    assert!(decoding(b"a,b,c,d,e,f").is_err());
    for header in [&b""[..], b"identity", b"gzip, identity", b"zstd", b"gzip,", b"g zip"] {
        assert!(decoding(header).unwrap().0.is_empty(), "{}", String::from_utf8_lossy(header));
    }
    assert_eq!(latin1_trim(b"\t \xa0gzip\x0b\x0c "), b"gzip");
}
