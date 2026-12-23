//! What the core reaches outside itself for: HTTPS requests to other services (GitHub, what
//! changed?, what's true?, Google Sheets) and the configuration that says whether it may (the
//! `process.env` today's backend reads). Both go through `App::outbound`, so a test answers every
//! request from a route table and sets the configuration it needs, and never touches the network
//! or the process environment.
//!
//! # Making a request
//!
//! ```ignore
//! use std::time::Duration;
//! use crate::outbound::{Failure, Request};
//!
//! // TS: fetch(url, { method: 'POST', headers: {...}, body, signal: AbortSignal.timeout(10_000) })
//! let request = Request::new("POST", "https://api.github.com/app/installations/7/access_tokens", Duration::from_secs(10))
//!     .header("accept", "application/vnd.github+json")
//!     .header("authorization", &format!("Bearer {jwt}"))
//!     .body(serde_json::to_vec(&body)?);
//! match app.outbound.send(&request) {
//!     Ok(response) if response.ok() => response.json(),      // res.ok, res.json()
//!     Ok(response) => ...,                                     // res.status, res.text()
//!     Err(Failure::Timeout) => ...,                            // the AbortSignal's TimeoutError
//!     Err(Failure::TooLarge) => ...,                           // the body passed `Request::limit`
//!     Err(Failure::Network(why)) => ...,                       // fetch's TypeError: no answer at all
//! }
//! ```
//!
//! One request is one exchange: nothing follows a redirect. A 301, 302, 303, 307 or 308 comes back as
//! soon as its headers arrive, with an empty body (`Response::is_redirect`, with its `location`
//! header), which is what `redirect: 'manual'` gives. `Request::reject_redirects` fails at the headers
//! for `redirect: 'error'`; a port of a fetch that follows redirects (fetch's default) makes a new
//! request for each hop. The timeout runs from the first connection attempt to the last byte the
//! client reads, as an `AbortSignal` passed to `fetch` covers reading the body too. Only `https:` URLs
//! are sent. `send` blocks: call it from an action's thread
//! (actions and jobs run outside any async runtime's tasks), never from async code.
//!
//! # Reading configuration
//!
//! `app.outbound.env("GITHUB_APP_ID")` is `process.env.GITHUB_APP_ID`: the process environment in
//! the app, `None` when unset. A port of `process.env.X ?? ''` is `.env("X").unwrap_or_default()`.
//! The desktop sets none of these, so every product answers as today's backend answers when it is
//! not configured.
//!
//! # In a test
//!
//! ```ignore
//! use crate::outbound::{Failure, Response, Routes};
//!
//! let w = World::new("github");
//! w.app.outbound.set_env(&[("GITHUB_APP_ID", "123"), ("GITHUB_APP_SLUG", "atlas-krnl")]);
//! // As fakeGitHub (github.test.ts:32-44) and routedFetch (tests/helpers/provisioning.ts:44-61): the
//! // first route whose key starts `"{METHOD} {url}"` answers; a request no route takes fails as a
//! // closed network would. A route keyed "" takes everything, so put it last for a catch-all.
//! let routes = w.app.outbound.route(
//!     Routes::new()
//!         .json("GET https://api.github.com/repositories/501", json!({ "id": 501 }))
//!         .on("POST https://changes.example/api/integration/krnl", |request| {
//!             Ok(Response::of_json(200, &json!({ "ok": true, "seen": request.text() })))
//!         })
//!         .on("GET https://docs.google.com/", |_| Err(Failure::Timeout))
//!         .on("", |_| Ok(Response::new(404, r#"{"message":"Not Found"}"#))),
//! );
//! // ... run the action ...
//! assert_eq!(routes.keys(), ["GET https://api.github.com/repositories/501"]);
//! assert_eq!(routes.seen()[0].header_value("authorization"), Some("Bearer t"));
//! ```
//!
//! `set_env` replaces the whole configuration: a name it does not list is unset.

use std::fmt;
use std::future::Future;
use std::net::IpAddr;
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::time::{timeout_at, Instant};
use tokio_rustls::rustls::{self, pki_types::ServerName};
use tokio_rustls::TlsConnector;
use url::{Host, Position, Url};

use crate::functions::agent_api::args::string_to_number;

pub(crate) mod decoding;
use decoding::Decoding;
#[cfg(feature = "github-stub")]
mod stub;

/// The most body a response may have unless the request says otherwise. Today's `res.json()` and
/// `res.text()` read any size; this keeps one answer from taking the device's memory.
pub const MAX_BODY: usize = 32 * 1024 * 1024;

/// Reads one configuration value by name: `process.env[name]` in the TS.
pub type Env = dyn Fn(&str) -> Option<String> + Send + Sync;
/// Makes one request: the network in the app, a route table in tests.
type Fetch = dyn Fn(&Request) -> Result<Response, ResponseFailure> + Send + Sync;

/// The network and the configuration, as the app reaches them (`App::outbound`).
pub struct Outbound {
    fetch: RwLock<Arc<Fetch>>,
    env: RwLock<Arc<Env>>,
}

impl Default for Outbound {
    /// The real network and the process environment.
    fn default() -> Self {
        Outbound { fetch: RwLock::new(Arc::new(network)), env: RwLock::new(Arc::new(|name| std::env::var(name).ok())) }
    }
}

impl Outbound {
    /// Sends `request` and reads its answer. See the module's documentation.
    pub fn send(&self, request: &Request) -> Result<Response, Failure> {
        self.send_with_body_errors(request).map_err(ResponseFailure::into_failure)
    }

    /// Distinguishes a failed `fetch()` from a failed read of the response body.
    pub(crate) fn send_with_body_errors(&self, request: &Request) -> Result<Response, ResponseFailure> {
        let fetch = self.fetch.read().unwrap_or_else(|e| e.into_inner()).clone();
        fetch(request)
    }

    /// One configuration value: `process.env[name]`.
    pub fn env(&self, name: &str) -> Option<String> {
        let env = self.env.read().unwrap_or_else(|e| e.into_inner()).clone();
        env(name)
    }

    /// Answers every request from `routes` from now on, and hands them back to read what was asked.
    #[cfg(test)]
    pub fn route(&self, routes: Routes) -> Arc<Routes> {
        let routes = Arc::new(routes);
        let answering = routes.clone();
        *self.fetch.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(move |request| answering.answer(request));
        routes
    }

    /// Sends every request for github.com to `{base}/web` and for api.github.com to `{base}/api`, over plain
    /// HTTP on a loopback address, and refuses every other request. Only `krnl-serve --github-stub` calls this.
    #[cfg(feature = "github-stub")]
    pub fn stub_github(&self, base: &str) -> anyhow::Result<()> {
        let url = Url::parse(base)?;
        let loopback = matches!(url.host(), Some(Host::Ipv4(ip)) if ip.is_loopback());
        anyhow::ensure!(url.scheme() == "http" && loopback, "--github-stub must be http://127.0.0.1:PORT");
        let base = base.trim_end_matches('/').to_owned();
        *self.fetch.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(move |request| stub::send(&base, request));
        Ok(())
    }

    /// Makes the configuration exactly `vars`: every other name is unset.
    #[cfg(test)]
    pub fn set_env(&self, vars: &[(&str, &str)]) {
        let vars: std::collections::HashMap<String, String> =
            vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        *self.env.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(move |name| vars.get(name).cloned());
    }
}

/// One request, as the TS passes it to `fetch`.
#[derive(Clone)]
pub struct Request {
    /// `init.method`, upper case: "GET", "POST", ...
    pub method: String,
    pub url: String,
    /// `init.headers`, in the order given. Names are matched without regard to case.
    pub headers: Vec<(String, String)>,
    /// `init.body`, if any.
    pub body: Option<Vec<u8>>,
    /// `AbortSignal.timeout(..)`.
    pub timeout: Duration,
    /// The most body the answer may have; past it the request fails with `Failure::TooLarge`.
    pub limit: usize,
    bounded_success_body: bool,
    reject_redirects: bool,
    /// Connect to this address instead of looking the host's name up again (`connect_to`).
    connect_to: Option<IpAddr>,
}

impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let header_value_lengths: Vec<_> = self.headers.iter().map(|(name, value)| (name, value.len())).collect();
        let url = Url::parse(&self.url).ok();
        f.debug_struct("Request")
            .field("method", &self.method)
            .field("path", &url.as_ref().map(Url::path))
            .field("header_value_lengths", &header_value_lengths)
            .field("body_len", &self.body.as_ref().map(Vec::len))
            .field("timeout", &self.timeout)
            .field("limit", &self.limit)
            .field("reject_redirects", &self.reject_redirects)
            .field("connect_to", &self.connect_to)
            .finish()
    }
}

impl Request {
    pub fn new(method: &str, url: &str, timeout: Duration) -> Request {
        Request {
            method: method.into(),
            url: url.into(),
            headers: Vec::new(),
            body: None,
            timeout,
            limit: MAX_BODY,
            bounded_success_body: false,
            reject_redirects: false,
            connect_to: None,
        }
    }

    pub fn header(mut self, name: &str, value: &str) -> Request {
        self.headers.push((name.into(), value.into()));
        self
    }

    pub fn body(mut self, body: impl Into<Vec<u8>>) -> Request {
        self.body = Some(body.into());
        self
    }

    /// The most body the answer may have, in bytes.
    pub fn limit(mut self, bytes: usize) -> Request {
        self.limit = bytes;
        self
    }

    /// Skip unsuccessful bodies. Cap successful bodies by declared length and decoded byte count.
    pub(crate) fn bounded_success_body(mut self, bytes: usize) -> Request {
        self.bounded_success_body = true;
        self.limit(bytes)
    }

    /// `redirect: 'error'`: reject a redirect without reading its body.
    pub(crate) fn reject_redirects(mut self) -> Request {
        self.reject_redirects = true;
        self
    }

    /// Connect to `address`, one the caller already looked the name up to and checked, so a second
    /// lookup cannot send the request somewhere else. The certificate is still checked for the name.
    pub(crate) fn connect_to(mut self, address: IpAddr) -> Request {
        self.connect_to = Some(address);
        self
    }

    fn check_redirect(&self, status: u16) -> Result<(), ResponseFailure> {
        if self.reject_redirects && is_redirect(status) {
            return Err(ResponseFailure::Request(Failure::Network("unexpected redirect".into())));
        }
        Ok(())
    }

    /// The first value of a header the caller set, by any case of its name.
    pub fn header_value(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    /// The body as text, for a test or stand-in that reads what was sent.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(self.body.as_deref().unwrap_or_default()).into_owned()
    }

    /// `"{method} {url}"`, what a route's key is matched against.
    pub fn key(&self) -> String {
        format!("{} {}", self.method, self.url)
    }
}

/// One answer. Redirects carry their status and headers, with an empty body.
#[derive(Clone)]
pub struct Response {
    pub status: u16,
    /// Every header, names in lower case, in the order they came.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl fmt::Debug for Response {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Response").field("status", &self.status).field("body_len", &self.body.len()).finish()
    }
}

impl Response {
    /// An answer with this status and body, for a route or stand-in.
    pub fn new(status: u16, body: impl Into<Vec<u8>>) -> Response {
        Response { status, headers: Vec::new(), body: body.into() }
    }

    /// An answer of JSON, as `Response.json(value, { status })` makes one.
    pub fn of_json(status: u16, value: &Value) -> Response {
        Response::new(status, value.to_string()).with_header("content-type", "application/json")
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Response {
        self.headers.push((name.to_ascii_lowercase(), value.into()));
        self
    }

    /// `res.ok`.
    pub fn ok(&self) -> bool {
        (200..=299).contains(&self.status)
    }

    /// Whether this is an answer fetch would follow, or refuse with `redirect: 'error'`.
    pub fn is_redirect(&self) -> bool {
        is_redirect(self.status)
    }

    /// `res.headers.get(name)`: every value of the header joined with ", ", or `None`.
    pub fn header(&self, name: &str) -> Option<String> {
        let values: Vec<&str> =
            self.headers.iter().filter(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str()).collect();
        (!values.is_empty()).then(|| values.join(", "))
    }

    // TS: hub/server/googleSheets.ts:55 boundedText checks the declaration before reading.
    fn check_declared_length(&self, limit: usize) -> Result<(), Failure> {
        let length = self.header("content-length").map_or(0.0, |v| string_to_number(&v));
        if length.is_finite() && length > limit as f64 {
            return Err(Failure::TooLarge);
        }
        Ok(())
    }

    fn should_read_body(&self, request: &Request) -> Result<bool, Failure> {
        // Redirects are acted on from their headers, as fetch does.
        if self.is_redirect() || (request.bounded_success_body && !self.ok()) {
            return Ok(false);
        }
        if request.bounded_success_body {
            self.check_declared_length(request.limit)?;
            return Ok(!matches!(self.status, 204 | 205));
        }
        Ok(true)
    }

    /// `res.text()`: UTF-8 with a leading byte order mark dropped and each bad sequence read as
    /// U+FFFD, as `TextDecoder` reads it.
    pub fn text(&self) -> String {
        let body = self.body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&self.body);
        String::from_utf8_lossy(body).into_owned()
    }

    /// `res.json()`, `None` where it would throw.
    pub fn json(&self) -> Option<Value> {
        serde_json::from_str(&self.text()).ok()
    }
}

fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

#[derive(Debug)]
pub(crate) enum ResponseFailure {
    Request(Failure),
    Body(Failure),
}

impl ResponseFailure {
    fn into_failure(self) -> Failure {
        match self {
            Self::Request(failure) | Self::Body(failure) => failure,
        }
    }
}

/// Why a request has no answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    /// The timeout passed first: `AbortSignal.timeout`'s `TimeoutError`.
    Timeout,
    /// The body passed the request's limit.
    TooLarge,
    /// No answer at all (no connection, a refused certificate, a broken exchange, a URL that is
    /// not https): what `fetch` rejects with a `TypeError` for. The text is for the log.
    Network(String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Timeout => f.write_str("the request timed out"),
            Failure::TooLarge => f.write_str("the answer is larger than the request allows"),
            Failure::Network(why) => write!(f, "fetch failed: {why}"),
        }
    }
}

impl std::error::Error for Failure {}

/// A route table for tests: the first route whose key starts `"{METHOD} {url}"` answers, and every
/// request is kept to read afterwards. See the module's documentation.
#[cfg(test)]
#[derive(Default)]
pub struct Routes {
    table: Vec<(String, Box<Route>)>,
    seen: std::sync::Mutex<Vec<Request>>,
}

#[cfg(test)]
type Route = dyn Fn(&Request) -> Result<(Response, Option<Failure>), Failure> + Send + Sync;

#[cfg(test)]
impl Routes {
    pub fn new() -> Routes {
        Routes::default()
    }

    /// Requests whose key starts with `prefix` are answered by `answer`.
    pub fn on(
        mut self,
        prefix: &str,
        answer: impl Fn(&Request) -> Result<Response, Failure> + Send + Sync + 'static,
    ) -> Routes {
        self.table.push((prefix.into(), Box::new(move |request| answer(request).map(|response| (response, None)))));
        self
    }

    /// Sends the response headers, then fails if the caller reads its body.
    pub(crate) fn on_body_failure(mut self, prefix: &str, response: Response, failure: Failure) -> Routes {
        self.table.push((prefix.into(), Box::new(move |_| Ok((response.clone(), Some(failure.clone()))))));
        self
    }

    /// Requests whose key starts with `prefix` are answered 200 with `value`, as fakeGitHub's table
    /// answers (github.test.ts:32-44).
    pub fn json(self, prefix: &str, value: Value) -> Routes {
        self.on(prefix, move |_| Ok(Response::of_json(200, &value)))
    }

    /// Every request sent, in order.
    pub fn seen(&self) -> Vec<Request> {
        self.seen.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Every request sent, as `"{METHOD} {url}"`.
    pub fn keys(&self) -> Vec<String> {
        self.seen().iter().map(Request::key).collect()
    }

    fn answer(&self, request: &Request) -> Result<Response, ResponseFailure> {
        self.seen.lock().unwrap_or_else(|e| e.into_inner()).push(request.clone());
        let key = request.key();
        let Some((_, answer)) = self.table.iter().find(|(prefix, _)| key.starts_with(prefix.as_str())) else {
            // TS: tests/helpers/provisioning.ts:59
            return Err(ResponseFailure::Request(Failure::Network(format!(
                "The test closed the network: {request:?}"
            ))));
        };
        let (mut response, body_failure) = answer(request).map_err(ResponseFailure::Request)?;
        request.check_redirect(response.status)?;
        if !response.should_read_body(request).map_err(ResponseFailure::Body)? {
            response.body.clear();
            return Ok(response);
        }
        if let Some(failure) = body_failure {
            return Err(ResponseFailure::Body(failure));
        }
        if response.body.len() > request.limit {
            return Err(ResponseFailure::Body(Failure::TooLarge));
        }
        Ok(response)
    }
}

/// TLS as Node sets it up for undici: TLS 1.2 or 1.3, offering only HTTP/1.1, and the certificate
/// checked against Mozilla's roots, the list Node ships and webpki-roots carries. The same set-up
/// as link previews (functions/link_preview/fetch.rs).
static TLS: LazyLock<TlsConnector> =
    LazyLock::new(|| tls(rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() }));

fn tls(roots: rustls::RootCertStore) -> TlsConnector {
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("ring offers TLS 1.2 and 1.3")
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    TlsConnector::from(Arc::new(config))
}

/// The headers undici's `fetch` adds when the caller set none of that name (undici
/// lib/web/fetch/index.js, httpNetworkOrCacheFetch). Bounded successful bodies also request
/// the content encodings fetch asks for on HTTPS.
const FETCH_DEFAULTS: [(&str, &str); 4] =
    [("accept", "*/*"), ("accept-language", "*"), ("sec-fetch-mode", "cors"), ("user-agent", "node")];

fn network(request: &Request) -> Result<Response, ResponseFailure> {
    run(request, async {
        let url = target(request)?;
        let tcp = connect(&url, request.connect_to).await?;
        exchange(tcp, &url, request, &TLS).await
    })
}

/// Reads the headers and body on a runtime of its own, under one deadline. A name lookup still
/// running when the time is up is left to finish on its own thread.
fn run(
    request: &Request,
    head: impl Future<Output = Result<hyper::Response<Incoming>, Failure>>,
) -> Result<Response, ResponseFailure> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| ResponseFailure::Request(failed(e)))?;
    let answer = runtime.block_on(async {
        let deadline = Instant::now() + request.timeout;
        let response = before(deadline, head).await.map_err(ResponseFailure::Request)?;
        request.check_redirect(response.status().as_u16())?;
        before(deadline, read_body(response, request)).await.map_err(ResponseFailure::Body)
    });
    runtime.shutdown_background();
    answer
}

async fn before<T>(deadline: Instant, work: impl Future<Output = Result<T, Failure>>) -> Result<T, Failure> {
    timeout_at(deadline, work).await.unwrap_or(Err(Failure::Timeout))
}

/// The URL to send to: only an https one.
fn target(request: &Request) -> Result<Url, Failure> {
    let url = Url::parse(&request.url).map_err(failed)?;
    if url.scheme() != "https" {
        return Err(Failure::Network("only https is sent".into()));
    }
    Ok(url)
}

/// A connection to the URL's host, trying each address it resolves to in turn, or to `pinned`.
async fn connect(url: &Url, pinned: Option<IpAddr>) -> Result<TcpStream, Failure> {
    let port = url.port_or_known_default().unwrap_or(443);
    if let Some(address) = pinned {
        return TcpStream::connect((address, port)).await.map_err(failed);
    }
    let host = match url.host() {
        Some(Host::Domain(name)) => name.to_owned(),
        Some(Host::Ipv4(address)) => address.to_string(),
        Some(Host::Ipv6(address)) => address.to_string(),
        None => return Err(Failure::Network("no host in URL".into())),
    };
    TcpStream::connect((host.as_str(), port)).await.map_err(failed)
}

/// TLS over `tcp`, the request, and the response headers.
async fn exchange(
    tcp: TcpStream,
    url: &Url,
    request: &Request,
    tls: &TlsConnector,
) -> Result<hyper::Response<Incoming>, Failure> {
    let host = url.host_str().unwrap_or_default();
    // Node matches the certificate's name without a final dot (tls.js `checkServerIdentity`).
    let name = host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    let name = ServerName::try_from(name.to_owned()).map_err(failed)?;
    let stream = tls.connect(name, tcp).await.map_err(failed)?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await.map_err(failed)?;
    // It stops with the runtime, once the answer has been read.
    tokio::spawn(connection);
    sender.send_request(wire(url, request)?).await.map_err(failed)
}

async fn read_body(response: hyper::Response<Incoming>, request: &Request) -> Result<Response, Failure> {
    let status = response.status().as_u16();
    // A header value is Latin-1 text to undici, one character a byte.
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| (name.as_str().to_owned(), value.as_bytes().iter().map(|&b| b as char).collect()))
        .collect();
    let mut result = Response { status, headers, body: Vec::new() };
    if !result.should_read_body(request)? {
        return Ok(result);
    }
    let mut encoding = Vec::new();
    if request.bounded_success_body {
        let values: Vec<&[u8]> =
            response.headers().get_all(hyper::header::CONTENT_ENCODING).iter().map(|value| value.as_bytes()).collect();
        encoding = values.join(&b", "[..]);
    }
    let mut decoding = Decoding::from_header(&encoding, request.limit)?;
    let mut body = response.into_body();
    while let Some(frame) = body.frame().await {
        let Ok(data) = frame.map_err(failed)?.into_data() else { continue };
        // TS: hub/server/googleSheets.ts:68-75. Count the bytes fetch would expose to its reader.
        if !decoding.write(&data, |piece| {
            if piece.len() > request.limit - result.body.len() {
                return Err(Failure::TooLarge);
            }
            result.body.extend_from_slice(piece);
            Ok(true)
        })? {
            break;
        }
    }
    Ok(result)
}

/// The request as it goes on the wire: Host, the caller's headers, fetch's defaults for those the
/// caller left out, and the body's length. fetch sends a length of 0 for a POST or PUT with no
/// body (Fetch standard, HTTP-network-or-cache fetch, step 8).
fn wire(url: &Url, request: &Request) -> Result<hyper::Request<Full<Bytes>>, Failure> {
    let host = url.host_str().unwrap_or_default();
    let authority = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let mut builder = hyper::Request::builder()
        .method(request.method.as_str())
        .uri(&url[Position::BeforePath..Position::AfterQuery])
        .header("host", authority);
    for (name, value) in &request.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    for (name, value) in FETCH_DEFAULTS {
        if request.header_value(name).is_none() {
            builder = builder.header(name, value);
        }
    }
    if request.bounded_success_body && request.header_value("accept-encoding").is_none() {
        builder = builder.header("accept-encoding", "br, gzip, deflate");
    }
    let body = request.body.clone().unwrap_or_default();
    if request.body.is_some() || matches!(request.method.as_str(), "POST" | "PUT") {
        builder = builder.header("content-length", body.len());
    }
    builder.body(Full::new(Bytes::from(body))).map_err(failed)
}

fn failed(e: impl std::fmt::Display) -> Failure {
    Failure::Network(e.to_string())
}

#[cfg(test)]
pub(crate) mod tests;
