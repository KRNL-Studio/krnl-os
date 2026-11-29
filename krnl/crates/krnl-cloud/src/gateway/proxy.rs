use std::future::Future;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::{Body, Bytes, HttpBody};
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, Version};
use axum::response::{IntoResponse, Response};
use hyper::body::Frame;
use hyper::client::conn::http1;
use hyper::upgrade::{self, OnUpgrade};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::time::{sleep, timeout, Instant, Sleep};

use crate::{FLOW_COOKIE, SESSION_COOKIE};

use super::{one, ConnectionGuard};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

pub(super) async fn send(
    req: Request,
    upstream: SocketAddr,
    host: &str,
    client: IpAddr,
    guard: ConnectionGuard,
) -> Response {
    let revoked = guard.group.subscribe();
    tokio::select! {
        biased;
        _ = disconnected(revoked) => unavailable(StatusCode::SERVICE_UNAVAILABLE),
        response = exchange(req, upstream, host, client, guard) => response,
    }
}

async fn disconnected(mut revoked: watch::Receiver<bool>) {
    let _ = revoked.wait_for(|value| *value).await;
}

async fn exchange(
    mut req: Request,
    upstream: SocketAddr,
    host: &str,
    client: IpAddr,
    guard: ConnectionGuard,
) -> Response {
    let websocket = req.method() == Method::GET && is_websocket(req.headers());
    if websocket
        && req.headers().contains_key(header::ORIGIN)
        && one(req.headers(), "origin") != Some(format!("https://{host}").as_str())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let socket = match timeout(CONNECT_TIMEOUT, TcpStream::connect(upstream)).await {
        Ok(Ok(socket)) => socket,
        Ok(Err(_)) => return unavailable(StatusCode::BAD_GATEWAY),
        Err(_) => return unavailable(StatusCode::GATEWAY_TIMEOUT),
    };
    let downstream = websocket.then(|| upgrade::on(&mut req));
    let req = upstream_request(req, host, client, websocket);
    let (mut sender, connection) = match http1::handshake(TokioIo::new(IdleIo::new(socket, IDLE_TIMEOUT))).await {
        Ok(pair) => pair,
        Err(_) => return unavailable(StatusCode::BAD_GATEWAY),
    };
    let revoked = guard.group.subscribe();
    tokio::spawn(async move {
        tokio::select! {
            biased;
            _ = disconnected(revoked) => (),
            _ = connection.with_upgrades() => (),
        }
    });
    let mut response = match sender.send_request(req).await {
        Ok(response) => response,
        Err(_) => return unavailable(StatusCode::BAD_GATEWAY),
    };
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let Some(downstream) = downstream.filter(|_| is_websocket(response.headers())) else {
            return unavailable(StatusCode::BAD_GATEWAY);
        };
        tokio::spawn(tunnel(downstream, upgrade::on(&mut response), guard));
        strip_headers(response.headers_mut());
        set_websocket(response.headers_mut());
        response.map(|_| Body::empty())
    } else {
        strip_headers(response.headers_mut());
        response.map(|body| {
            Body::new(RevocableBody {
                body: Body::from_stream(Body::new(body).into_data_stream()),
                revoked: Box::pin(disconnected(guard.group.subscribe())),
                guard: Some(guard),
            })
        })
    }
}

fn upstream_request(req: Request, host: &str, client: IpAddr, websocket: bool) -> Request {
    let (mut parts, body) = req.into_parts();
    let path = parts.uri.path_and_query().expect("origin-form request");
    parts.uri = Uri::builder().path_and_query(path.clone()).build().expect("valid path and query");
    parts.version = Version::HTTP_11;
    let headers = &mut parts.headers;
    strip_headers(headers);
    strip_dashboard_cookies(headers);
    let host = HeaderValue::from_str(host).expect("validated hostname");
    headers.insert(header::HOST, host.clone());
    headers.insert("x-forwarded-host", host);
    headers.insert("x-forwarded-for", HeaderValue::from_str(&client.to_string()).expect("valid IP address"));
    headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
    if websocket {
        set_websocket(headers);
    } else {
        headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    let body = if body.is_end_stream() {
        Body::empty()
    } else {
        if let Some(length) = body.size_hint().exact() {
            headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
        } else {
            headers.remove(header::CONTENT_LENGTH);
            headers.insert(header::TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
        }
        // The stream carries data frames only. Trailers cannot reintroduce a stripped header.
        Body::from_stream(body.into_data_stream())
    };
    Request::from_parts(parts, body)
}

fn connection_tokens(headers: &HeaderMap) -> impl Iterator<Item = &str> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(',').map(str::trim))
}

fn is_websocket(headers: &HeaderMap) -> bool {
    one(headers, "upgrade").is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
        && connection_tokens(headers).any(|v| v.eq_ignore_ascii_case("upgrade"))
}

fn set_websocket(headers: &mut HeaderMap) {
    headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
}

fn strip_headers(headers: &mut HeaderMap) {
    let connection_headers: Vec<_> =
        connection_tokens(headers).filter_map(|name| HeaderName::from_bytes(name.as_bytes()).ok()).collect();
    for name in connection_headers {
        headers.remove(name);
    }
    let stripped: Vec<_> = headers.keys().filter(|name| strip(name.as_str())).cloned().collect();
    for name in stripped {
        headers.remove(name);
    }
}

fn strip(name: &str) -> bool {
    let normalized = name.contains('_').then(|| name.replace('_', "-"));
    let name = normalized.as_deref().unwrap_or(name);
    matches!(
        name,
        "connection"
            | "keep-alive"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "via"
            | "forwarded"
            | "x-real-ip"
            | "true-client-ip"
            | "client-ip"
            | "x-client-ip"
            | "x-cluster-client-ip"
            | "x-vercel-forwarded-for"
            | "cf-connecting-ip"
            | "cf-connecting-ipv6"
            | "cf-pseudo-ipv4"
            | "fastly-client-ip"
            | "x-krnl-verified-caller"
            | "x-krnl-person"
    ) || ["proxy-", "fly-", "x-forwarded", "x-original-", "x-rewrite-", "x-envoy-", "x-real-"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

fn strip_dashboard_cookies(headers: &mut HeaderMap) {
    let kept = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';').map(str::trim))
        .filter(|pair| pair.split_once('=').is_some_and(|(name, _)| !matches!(name, SESSION_COOKIE | FLOW_COOKIE)))
        .collect::<Vec<_>>()
        .join("; ");
    headers.remove(header::COOKIE);
    if !kept.is_empty() {
        headers.insert(header::COOKIE, HeaderValue::from_str(&kept).expect("valid cookie header"));
    }
}

struct RevocableBody {
    body: Body,
    revoked: Pin<Box<dyn Future<Output = ()> + Send>>,
    guard: Option<ConnectionGuard>,
}

impl HttpBody for RevocableBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        if self.guard.is_none() {
            return Poll::Ready(None);
        }
        if self.revoked.as_mut().poll(cx).is_ready() {
            self.guard.take();
            return Poll::Ready(Some(Err(axum::Error::new(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "workspace route revoked",
            )))));
        }
        let frame = Pin::new(&mut self.body).poll_frame(cx);
        if matches!(frame, Poll::Ready(None | Some(Err(_)))) {
            self.guard.take();
        }
        frame
    }
}

async fn tunnel(downstream: OnUpgrade, upstream: OnUpgrade, guard: ConnectionGuard) {
    tokio::select! {
        biased;
        _ = disconnected(guard.group.subscribe()) => (),
        _ = bridge(downstream, upstream) => (),
    }
}

async fn bridge(downstream: OnUpgrade, upstream: OnUpgrade) {
    if let Ok(Ok((downstream, upstream))) =
        timeout(CONNECT_TIMEOUT, async { tokio::try_join!(downstream, upstream) }).await
    {
        let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(downstream), &mut TokioIo::new(upstream)).await;
    }
}

fn unavailable(status: StatusCode) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], "Workspace unavailable.").into_response()
}

/// Apply one idle deadline to the upstream connection, including after an upgrade.
struct IdleIo {
    socket: TcpStream,
    sleep: Pin<Box<Sleep>>,
    idle: Duration,
}

impl IdleIo {
    fn new(socket: TcpStream, idle: Duration) -> Self {
        Self { socket, sleep: Box::pin(sleep(idle)), idle }
    }

    fn progress(&mut self) {
        self.sleep.as_mut().reset(Instant::now() + self.idle);
    }

    fn check_idle(&mut self, cx: &mut Context<'_>) -> io::Result<()> {
        match self.sleep.as_mut().poll(cx) {
            Poll::Ready(()) => Err(io::Error::new(io::ErrorKind::TimedOut, "upstream connection idle")),
            Poll::Pending => Ok(()),
        }
    }
}

impl AsyncRead for IdleIo {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        self.check_idle(cx)?;
        let filled = buf.filled().len();
        let result = Pin::new(&mut self.socket).poll_read(cx, buf);
        if buf.filled().len() > filled {
            self.progress();
        }
        result
    }
}

impl AsyncWrite for IdleIo {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        self.check_idle(cx)?;
        let result = Pin::new(&mut self.socket).poll_write(cx, buf);
        if matches!(result, Poll::Ready(Ok(n)) if n > 0) {
            self.progress();
        }
        result
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::time::advance;

    #[tokio::test(start_paused = true)]
    async fn activity_extends_the_idle_deadline_and_silence_closes_the_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (socket, accepted) = tokio::join!(TcpStream::connect(address), listener.accept());
        let mut peer = accepted.unwrap().0;
        let mut io = IdleIo::new(socket.unwrap(), IDLE_TIMEOUT);
        let half = IDLE_TIMEOUT / 2;
        advance(half).await;
        peer.write_all(b"a").await.unwrap();
        assert_eq!(io.read_u8().await.unwrap(), b'a');
        advance(half).await;
        io.write_all(b"b").await.unwrap();
        assert_eq!(peer.read_u8().await.unwrap(), b'b');
        advance(IDLE_TIMEOUT).await;
        assert_eq!(io.read_u8().await.unwrap_err().kind(), io::ErrorKind::TimedOut);
    }
}
