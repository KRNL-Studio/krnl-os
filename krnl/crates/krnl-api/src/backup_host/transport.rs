use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::{ensure, Result};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper::header::{ACCEPT_ENCODING, CONNECTION, CONTENT_TYPE, HOST};
use hyper_util::rt::TokioIo;
use krnl_sync::backup::client::{HttpRequest, HttpResponse, Method, Transport, HOSTED_ORIGIN};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::rustls::{self, pki_types::ServerName};
use tokio_rustls::TlsConnector;

const TIMEOUT: Duration = Duration::from_secs(30);

static TLS: LazyLock<TlsConnector> = LazyLock::new(|| {
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("ring supports TLS 1.2 and TLS 1.3")
        .with_root_certificates(rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() })
        .with_no_client_auth();
    TlsConnector::from(Arc::new(config))
});

/// The release transport takes no URL, redirect policy, profile credentials or proxy configuration.
pub struct HostedTransport;

impl Transport for HostedTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let origin = HOSTED_ORIGIN.strip_prefix("https://").expect("HTTPS backup origin");
        tokio::time::timeout(TIMEOUT, async {
            let server = ServerName::try_from(origin)?;
            let socket = TcpStream::connect((origin, 443)).await?;
            exchange(TLS.connect(server, socket).await?, origin, request).await
        })
        .await
        .map_err(|_| anyhow::anyhow!("hosted backup request timed out"))?
        // HTTP errors may include request URIs. Never propagate them across the transport.
        .map_err(|_| anyhow::anyhow!("hosted backup HTTPS request failed"))
    }
}

struct ConnectionTask(tokio::task::JoinHandle<Result<(), hyper::Error>>);

impl Drop for ConnectionTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) async fn exchange(
    socket: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    authority: &str,
    request: HttpRequest,
) -> Result<HttpResponse> {
    let uri: hyper::Uri = request.path.parse()?;
    ensure!(
        uri.authority().is_none()
            && uri.scheme().is_none()
            && uri.query().is_none()
            && uri.path().starts_with("/api/backup/v1/"),
        "invalid hosted backup request path"
    );
    let mut outgoing = hyper::Request::builder()
        .method(match request.method {
            Method::Post => hyper::Method::POST,
            Method::Put => hyper::Method::PUT,
        })
        .uri(uri)
        .header(HOST, authority)
        .header(CONNECTION, "close")
        .header(ACCEPT_ENCODING, "identity")
        .header(CONTENT_TYPE, request.content_type);
    if let Some((request_id, signature)) = request.part_signature {
        outgoing = outgoing
            .header("x-krnl-backup-request-id", hex::encode(request_id.0))
            .header("x-krnl-backup-signature", hex::encode(signature.0));
    }
    let (mut sender, connection) = http1::handshake(TokioIo::new(socket)).await?;
    let _connection = ConnectionTask(tokio::spawn(connection));
    let response = sender.send_request(outgoing.body(Full::new(Bytes::from(request.body)))?).await?;
    let status = response.status().as_u16();
    ensure!(!(300..400).contains(&status), "hosted backup returned a redirect");
    let content_type = response.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
    let content_type = content_type.to_owned();
    if let Some(length) = response.headers().get(hyper::header::CONTENT_LENGTH) {
        ensure!(length.to_str()?.parse::<u64>()? <= request.response_limit as u64, "backup response too large");
    }
    let mut incoming = response.into_body();
    let mut body = Vec::new();
    while let Some(frame) = incoming.frame().await {
        if let Ok(bytes) = frame?.into_data() {
            ensure!(bytes.len() <= request.response_limit - body.len(), "backup response too large");
            body.extend_from_slice(&bytes);
        }
    }
    Ok(HttpResponse { status, content_type, body })
}
