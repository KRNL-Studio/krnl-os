use super::*;
use crate::functions::world::World;
use axum::http::Request as HttpRequest;
use krnl_store::test_support::{test_dir, TempDir};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::mpsc;

pub(crate) const HOST: &str = "forms.example.test";
const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

pub(crate) struct Directory(TempDir);

impl Directory {
    pub(crate) fn new() -> Self {
        let dir = test_dir("ki-");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        self.0.path()
    }
}

pub(crate) async fn connector(
    ingress: &PublicIngress,
    method: &str,
    token: &str,
    ip: &str,
    body: &str,
) -> (u16, HeaderMap, String) {
    let stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
    let (mut requests, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    let task = tokio::spawn(connection);
    let request = HttpRequest::builder()
        .method(method)
        .uri(format!("/api/forms/{token}"))
        .header(header::HOST, HOST)
        .header(CLIENT_IP, ip)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_owned()))
        .unwrap();
    let response = requests.send_request(request).await.unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(Body::new(body), 1024 * 1024).await.unwrap();
    task.await.unwrap().unwrap();
    (parts.status.as_u16(), parts.headers, String::from_utf8(bytes.to_vec()).unwrap())
}

fn fake<F, Fut>(directory: &Directory, world: &World, dispatch: F) -> PublicIngress
where
    F: Fn(Arc<App>, Request) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    let mut ingress = PublicIngress::bind_with(directory.path(), HOST, &world.ws, dispatch).unwrap();
    ingress.set_profile(Some(world.app.clone()));
    ingress
}

async fn exchange(ingress: &PublicIngress, request: impl AsRef<[u8]>) -> String {
    let mut stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
    stream.write_all(request.as_ref()).await.unwrap();
    read_answer(stream).await
}

async fn read_answer(mut stream: UnixStream) -> String {
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).await.unwrap();
    String::from_utf8(bytes).unwrap()
}

fn start_request(method: &str, target: &str) -> String {
    format!("{method} {target} HTTP/1.1\r\nHost: {HOST}\r\ncf-connecting-ip: 192.0.2.1\r\n")
}

fn assert_status(response: &str, status: u16) {
    assert!(response.starts_with(&format!("HTTP/1.1 {status} ")), "{response:?}");
}

#[tokio::test]
async fn private_socket_has_one_owner_and_refuses_unsafe_bindings() {
    let directory = Directory::new();
    let ws = krnl_core::new_id(Table::Workspaces);
    for wrong in ["localhost", "127.0.0.1", "forms.example.test:443", "*.example.test", "forms.example.test."] {
        assert!(PublicIngress::bind(directory.path(), wrong, &ws).is_err());
    }
    assert!(PublicIngress::bind(directory.path(), HOST, "not a workspace").is_err());
    fs::set_permissions(directory.path(), fs::Permissions::from_mode(0o750)).unwrap();
    assert!(PublicIngress::bind(directory.path(), HOST, &ws).is_err());
    fs::set_permissions(directory.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let ingress = PublicIngress::bind(directory.path(), HOST, &ws).unwrap();
    let path = ingress.socket_path().to_owned();
    assert_eq!(fs::symlink_metadata(&path).unwrap().mode() & 0o777, 0o600);
    assert!(PublicIngress::bind(directory.path(), HOST, &ws).is_err());
    assert_eq!(connector(&ingress, "GET", TOKEN, "192.0.2.1", "").await.0, 503);
    drop(ingress);
    assert!(!path.exists());
    assert!(UnixStream::connect(path).await.is_err());
}

#[tokio::test]
async fn only_the_connector_address_crosses_the_boundary() {
    let directory = Directory::new();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, |app, request| async move {
        assert!(app.store.path().is_file());
        assert_eq!(request.headers().len(), 1);
        assert_eq!(request.headers()[header::CONTENT_TYPE], "application/json");
        request.extensions().get::<RequestContext>().unwrap().client().to_string().into_response()
    });
    let path = format!("{FORM_PREFIX}{TOKEN}");
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {HOST}\r\ncf-connecting-ip: ::ffff:192.0.2.1\r\n\
         Forwarded: for=203.0.113.7\r\nx-forwarded-for: 203.0.113.8\r\nx-real-ip: 203.0.113.9\r\n\
         x-vercel-forwarded-for: 203.0.113.10\r\ntrue-client-ip: 203.0.113.11\r\ncf-connecting-ipv6: 2001:db8::1\r\n\
         authorization: Bearer fixture\r\nx-krnl-person: root\r\nx-atlas-agent: a\r\n\
         origin: https://example.test\r\nidempotency-key: fixture\r\nContent-Type: application/json\r\n\r\n"
    );
    let answer = exchange(&ingress, request).await;
    assert_status(&answer, 200);
    assert!(answer.ends_with("\r\n\r\n192.0.2.1"));
    for ip in ["2001:DB8::1", "192.0.2.1"] {
        let response = connector(&ingress, "GET", TOKEN, ip, "").await;
        assert_eq!(response.0, 200);
        assert_eq!(response.2, ip.to_lowercase());
    }
    for invalid in [
        "",
        "cf-connecting-ip: fake\r\n",
        "cf-connecting-ip: 192.0.2.1, 203.0.113.7\r\n",
        "cf-connecting-ip: 192.0.2.1\r\nCF-Connecting-IP: 192.0.2.1\r\n",
        "cf-connecting-ip: 192.0.2.1:443\r\n",
        "cf-connecting-ip: fe80::1%lo0\r\n",
    ] {
        let answer = exchange(
            &ingress,
            format!("GET {path} HTTP/1.1\r\nHost: {HOST}\r\n{invalid}x-forwarded-for: 192.0.2.1\r\n\r\n"),
        )
        .await;
        assert_status(&answer, 400);
    }
}

#[tokio::test]
async fn host_path_and_method_are_exact() {
    let directory = Directory::new();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, |_, _| async { panic!("Rejected request reached the controller") });
    let path = format!("{FORM_PREFIX}{TOKEN}");
    for host in [
        "",
        "Host: 127.0.0.1:46831\r\n",
        "Host: forms.example.test:443\r\n",
        "Host: forms.example.test.evil.test\r\n",
        "Host: forms.example.test, evil.test\r\n",
        "Host: forms.example.test\r\nHost: forms.example.test\r\n",
        "Host: FORMS.EXAMPLE.TEST\r\n",
        "Host: forms.example.test.\r\n",
    ] {
        let answer =
            exchange(&ingress, format!("GET {path} HTTP/1.1\r\n{host}cf-connecting-ip: 192.0.2.1\r\n\r\n")).await;
        assert_status(&answer, 421);
    }
    for target in [
        format!("https://{HOST}{path}"),
        format!("https://other.example.test{path}"),
        format!("/{path}"),
        format!("/api/forms/../forms/{TOKEN}"),
        format!("/api/forms/./{TOKEN}"),
        format!("/api/forms/%2e%2e/{TOKEN}"),
        format!("/api/forms/%252f{TOKEN}"),
        format!("/api/forms/%30{}", &TOKEN[1..]),
        format!("/api/forms/{TOKEN}%00"),
        format!("/api\\forms/{TOKEN}"),
        format!("{path}?__path=rpc"),
        format!("{path}?"),
        format!("{path}#fragment"),
    ] {
        let answer = exchange(&ingress, format!("{}\r\n", start_request("GET", &target))).await;
        assert_status(&answer, 400);
    }
    for target in [
        "/api/forms".to_owned(),
        FORM_PREFIX.to_owned(),
        format!("{path}/"),
        format!("/api/forms//{TOKEN}"),
        format!("/api/forms/nested/{TOKEN}"),
        format!("/api/forms/{}", TOKEN.to_uppercase()),
    ] {
        let answer = exchange(&ingress, format!("{}\r\n", start_request("GET", &target))).await;
        assert_status(&answer, 404);
    }
    // At the limit the server can reject without the rest of the line or any headers.
    let prefix = "GET /";
    let oversized = format!("{prefix}{}", "a".repeat(REQUEST_LINE_LIMIT as usize - prefix.len()));
    assert_status(&exchange(&ingress, oversized).await, 414);
    for method in ["HEAD", "PUT", "DELETE", "OPTIONS", "PATCH", "CONNECT", "TRACE", "get"] {
        let answer = exchange(&ingress, format!("{}\r\n", start_request(method, &path))).await;
        assert_status(&answer, 404);
    }
}

#[tokio::test]
async fn every_private_route_is_refused_before_dispatch() {
    let directory = Directory::new();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, |_, _| async { panic!("Private route reached the controller") });
    // Inventory of the explicit app routes and merged routers in crate::router, plus the SPA
    // fallback, native handoffs and MCP paths dispatched by normalisation middleware.
    for path in [
        "/",
        "/settings",
        "/assets/index.js",
        "/agent/atlas-runner.mjs",
        "/api/rpc",
        "/api/realtime-token",
        "/api/native/reauthenticate",
        "/api/config",
        "/api/client-error",
        "/api/storage/upload",
        "/api/storage/private-file",
        "/api/attachments/private-file",
        "/api/health",
        "/realtime/v1/websocket",
        "/realtime/v1/api/broadcast",
        "/api/agent",
        "/api/devmode",
        "/api/devmode/frame",
        "/api/devmode/frame.js",
        "/api/devmode/call",
        "/.well-known/devmode-jwks.json",
        "/api/history",
        "/api/history/",
        "/api/history/other",
        "/api/pair",
        "/api/native/mcp-handoff",
        "/api/native/mcp-handoff/poll",
        "/api/native/mcp-handoff/review/done",
        "/api/test/jobs",
        "/api/integration/whats-true/events",
        "/api/github/setup",
        "/api/github/webhook",
        "/api/missing-asset",
    ]
    .into_iter()
    .chain(krnl_mcp::PATHS)
    {
        for method in ["GET", "POST"] {
            let answer = exchange(
                &ingress,
                format!(
                    "{}authorization: Bearer launch-token-fixture\r\nupgrade: websocket\r\n\r\n",
                    start_request(method, path)
                ),
            )
            .await;
            assert_status(&answer, 404);
        }
    }
}

#[tokio::test]
async fn declared_and_streamed_body_caps_apply_before_dispatch() {
    let directory = Directory::new();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, |_, req| async move {
        let body = to_bytes(req.into_body(), FORM_BODY_LIMIT).await.unwrap();
        assert!(body.len() == FORM_BODY_LIMIT);
        StatusCode::OK.into_response()
    });
    let start = start_request("POST", &format!("{FORM_PREFIX}{TOKEN}"));
    let answer = exchange(&ingress, format!("{start}Content-Length: {}\r\n\r\n", FORM_BODY_LIMIT + 1)).await;
    assert_status(&answer, 413);
    for headers in [
        "Transfer-Encoding: gzip, chunked",
        "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked",
        "Content-Type: application/json\r\nContent-Type: application/x-www-form-urlencoded",
    ] {
        assert_status(&exchange(&ingress, format!("{start}{headers}\r\n\r\n")).await, 400);
    }
    let mut stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
    stream.write_all(format!("{start}Transfer-Encoding: chunked\r\n\r\n").as_bytes()).await.unwrap();
    for _ in 0..4 {
        stream.write_all(b"10000\r\n").await.unwrap();
        stream.write_all(&vec![b'x'; 65536]).await.unwrap();
        stream.write_all(b"\r\n").await.unwrap();
    }
    stream.write_all(b"1\r\nx\r\n").await.unwrap();
    // The terminator is deliberately absent: the first excess byte is enough.
    assert_status(&read_answer(stream).await, 413);
    let answer = connector(&ingress, "POST", TOKEN, "192.0.2.1", &"x".repeat(FORM_BODY_LIMIT)).await;
    assert_eq!(answer.0, 200);
    assert_status(
        &exchange(&ingress, format!("{start}Content-Encoding: gzip\r\nContent-Length: 0\r\n\r\n")).await,
        415,
    );
}

async fn waiting_for_body(ingress: &PublicIngress) -> UnixStream {
    let mut stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
    let request = format!(
        "{}Expect: 100-continue\r\nContent-Length: 12\r\n\r\n",
        start_request("POST", &format!("{FORM_PREFIX}{TOKEN}"))
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut ack = [0; b"HTTP/1.1 100 Continue\r\n\r\n".len()];
    stream.read_exact(&mut ack).await.unwrap();
    assert_eq!(&ack, b"HTTP/1.1 100 Continue\r\n\r\n");
    stream
}

#[tokio::test]
async fn slow_body_uses_the_same_deadline_and_profile_removal_interrupts_body() {
    let directory = Directory::new();
    let world = World::new("public-ingress");
    let mut ingress = fake(&directory, &world, |_, _| async { panic!("Incomplete request reached the controller") });
    let slow = waiting_for_body(&ingress).await;
    // Pause only after the wire-level acknowledgement, so the request already owns its deadline.
    time::pause();
    time::advance(DEADLINE).await;
    assert_status(&read_answer(slow).await, 408);
    time::resume();
    let loading = waiting_for_body(&ingress).await;
    ingress.set_profile(None);
    let answer = read_answer(loading).await;
    assert_status(&answer, 503);
    assert!(answer.contains("retry-after: 5\r\n"));
    let answer = connector(&ingress, "GET", TOKEN, "192.0.2.8", "").await;
    assert_eq!(answer.0, 503);
    assert_eq!(answer.1[header::RETRY_AFTER], "5");
}

#[tokio::test]
async fn per_address_and_hostname_budgets_are_sliding_and_canonical() {
    let directory = Directory::new();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, |_, _| async { StatusCode::OK.into_response() });
    for subnet in 1..=5 {
        let ip = format!("192.0.2.{subnet}");
        for _ in 0..PER_ADDRESS {
            assert_eq!(connector(&ingress, "GET", TOKEN, &ip, "").await.0, 200);
        }
        let (status, headers, _) = connector(&ingress, "GET", TOKEN, &format!("::ffff:{ip}"), "").await;
        assert_eq!(status, 429);
        assert!((1..=60).contains(&headers[header::RETRY_AFTER].to_str().unwrap().parse::<u64>().unwrap()));
    }
    let (status, headers, _) = connector(&ingress, "GET", TOKEN, "2001:db8::1", "").await;
    assert_eq!(status, 429);
    assert!(headers.contains_key(header::RETRY_AFTER));

    let now = Instant::now();
    let mut limiter = Rate::default();
    let ip = "192.0.2.1".parse().unwrap();
    for _ in 0..PER_ADDRESS {
        limiter.admit(now, ip).unwrap();
    }
    assert_eq!(limiter.admit(now + MINUTE - Duration::from_millis(1), ip), Err(1));
    assert_eq!(limiter.admit(now + MINUTE, ip), Ok(()));
    assert_eq!(limiter.minute.len(), 1);
}

#[tokio::test]
async fn sixteen_slots_and_controller_deadline_bound_in_flight_requests() {
    let directory = Directory::new();
    let (entered, mut entering) = mpsc::unbounded_channel();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, move |_, _| {
        let entered = entered.clone();
        async move {
            entered.send(()).unwrap();
            std::future::pending::<Response>().await
        }
    });
    let mut streams = Vec::new();
    for slot in 0..CONCURRENT {
        let mut stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
        // Spread over addresses in different networks: one address may hold only
        // PER_ADDRESS_IN_FLIGHT of the slots, and one network PER_NETWORK_IN_FLIGHT.
        let request = start_request("GET", &format!("{FORM_PREFIX}{TOKEN}"))
            .replace("192.0.2.1", &format!("198.51.{}.1", slot / PER_ADDRESS_IN_FLIGHT));
        stream.write_all(format!("{request}\r\n").as_bytes()).await.unwrap();
        entering.recv().await.unwrap();
        streams.push(stream);
    }
    let answer = connector(&ingress, "GET", TOKEN, "192.0.2.2", "").await;
    assert_eq!(answer.0, 429);
    assert_eq!(answer.1[header::RETRY_AFTER], "1");
    time::pause();
    time::advance(DEADLINE).await;
    for stream in streams {
        assert_status(&read_answer(stream).await, 504);
    }
}

#[tokio::test]
async fn one_address_holds_only_its_share_of_the_slots() {
    let directory = Directory::new();
    let (entered, mut entering) = mpsc::unbounded_channel();
    let world = World::new("public-ingress");
    let ingress = fake(&directory, &world, move |_, _| {
        let entered = entered.clone();
        async move {
            entered.send(()).unwrap();
            std::future::pending::<Response>().await
        }
    });
    // Slow requests from one address (192.0.2.1) stop at its share, not at the global sixteen.
    let mut streams = Vec::new();
    for _ in 0..PER_ADDRESS_IN_FLIGHT {
        let mut stream = UnixStream::connect(ingress.socket_path()).await.unwrap();
        let request = start_request("GET", &format!("{FORM_PREFIX}{TOKEN}"));
        stream.write_all(format!("{request}\r\n").as_bytes()).await.unwrap();
        entering.recv().await.unwrap();
        streams.push(stream);
    }
    let answer = connector(&ingress, "GET", TOKEN, "192.0.2.1", "").await;
    assert_eq!(answer.0, 429);
    assert_eq!(answer.1[header::RETRY_AFTER], "1");
    // Another visitor still gets through to the controller.
    let mut other = UnixStream::connect(ingress.socket_path()).await.unwrap();
    let request = start_request("GET", &format!("{FORM_PREFIX}{TOKEN}")).replace("192.0.2.1", "192.0.2.2");
    other.write_all(format!("{request}\r\n").as_bytes()).await.unwrap();
    entering.recv().await.unwrap();
    drop((streams, other));
}

#[test]
fn an_ipv6_slash_64_shares_one_budget() {
    let now = Instant::now();
    let mut limiter = Rate::default();
    for host in 1..=PER_ADDRESS {
        let ip: IpAddr = format!("2001:db8::{host:x}").parse().unwrap();
        limiter.admit(now, budget_key(ip)).unwrap();
    }
    let same_64: IpAddr = "2001:db8::ffff:1".parse().unwrap();
    assert!(limiter.admit(now, budget_key(same_64)).is_err());
    let next_64: IpAddr = "2001:db8:0:1::1".parse().unwrap();
    assert_eq!(limiter.admit(now, budget_key(next_64)), Ok(()));
    let v4: IpAddr = "192.0.2.1".parse().unwrap();
    assert_eq!(budget_key(v4), v4);
}

/// A client with several /64s, or several IPv4 addresses side by side, still holds only its network's
/// share of the slots.
#[test]
fn one_network_holds_only_its_share_of_the_slots() {
    for (base, other_net) in [("2001:db8:1:{}::1", "2001:db8:2::1"), ("203.0.113.{}", "203.0.114.1")] {
        let in_flight = InFlight::default();
        let mut held = Vec::new();
        for n in 0..PER_NETWORK_IN_FLIGHT / PER_ADDRESS_IN_FLIGHT {
            let address: IpAddr = base.replace("{}", &(n + 1).to_string()).parse().unwrap();
            for _ in 0..PER_ADDRESS_IN_FLIGHT {
                held.push(AddressSlot::take(&in_flight, address).expect("within the address's share"));
            }
        }
        let next: IpAddr = base.replace("{}", "99").parse().unwrap();
        assert!(AddressSlot::take(&in_flight, next).is_none(), "{next} took more than its network's share");
        let other: IpAddr = other_net.parse().unwrap();
        assert!(AddressSlot::take(&in_flight, other).is_some(), "{other} is another network");
        // A freed slot can be taken again, and nothing is left counted once all are dropped.
        held.pop();
        held.push(AddressSlot::take(&in_flight, next).expect("a freed slot"));
        drop(held);
        assert!(in_flight.lock().unwrap().is_empty());
    }
}
