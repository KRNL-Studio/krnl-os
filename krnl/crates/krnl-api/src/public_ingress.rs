//! The member device's public HTTP boundary. Only the connector account can reach this socket.
use std::collections::{HashMap, VecDeque};
use std::error::Error;
use std::fs;
use std::future::Future;
use std::net::IpAddr;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, RwLockReadGuard};
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use axum::body::{to_bytes, Body};
use axum::extract::Request;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use http_body_util::LengthLimitError;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use krnl_core::{id::is_id_of, Table};
use tokio::io::{self, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{self, Instant};

use crate::devmode_handoff::{self, Handoff};
use crate::functions::{devmode_http::member, serve_public_form, valid_form_token, FORM_BODY_LIMIT};
use crate::App;

mod desktop;
pub use desktop::DesktopPublication;

const CLIENT_IP: HeaderName = HeaderName::from_static("cf-connecting-ip");
const FORM_PREFIX: &str = "/api/forms/";
const DEADLINE: Duration = Duration::from_secs(15);
const HEADER_DEADLINE: Duration = Duration::from_secs(5);
const REQUEST_LINE_LIMIT: u64 = 8192;
const MINUTE: Duration = Duration::from_secs(60);
const PER_ADDRESS: usize = 120;
const PER_HOSTNAME: usize = 600;
const CONCURRENT: usize = 16;
const SOCKET_NAME: &str = "public.sock";

struct Publication {
    hostname: String,
    workspace: String,
}

pub(crate) struct Profile {
    app: Arc<App>,
    publication: Arc<Publication>,
    accepting: AtomicBool,
    transactions: RwLock<()>,
    pub(crate) devmode: Handoff,
    pub(crate) devmode_shots: member::Tickets,
}

struct Admitted {
    profile: Arc<Profile>,
    deadline: Instant,
    live: AtomicBool,
    _permit: OwnedSemaphorePermit,
}

/// Identity and authority set by the ingress after validating the trusted connector request.
#[derive(Clone)]
pub(crate) struct RequestContext {
    admit: Arc<Admitted>,
    client: IpAddr,
}

impl RequestContext {
    pub(crate) fn client(&self) -> IpAddr {
        self.client
    }

    pub(crate) fn workspace(&self) -> &str {
        self.profile().workspace()
    }

    pub(crate) fn profile(&self) -> &Profile {
        &self.admit.profile
    }

    /// Acquire after entering a store transaction and hold through commit. Closing a profile
    /// waits for transactions that already entered, and rejects queued and later work.
    pub(crate) fn enter(&self) -> Option<RwLockReadGuard<'_, ()>> {
        let transaction = self.profile().enter()?;
        (self.admit.live.load(Ordering::Acquire) && Instant::now() < self.admit.deadline).then_some(transaction)
    }
}

struct CancelOnDrop(Arc<Admitted>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.live.store(false, Ordering::Release);
    }
}

struct SocketFile {
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl Drop for SocketFile {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path).is_ok_and(|m| m.dev() == self.device && m.ino() == self.inode) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn bind_socket(directory: &Path) -> Result<(UnixListener, SocketFile, u32)> {
    ensure!(directory.is_absolute(), "Public ingress directory must have an absolute path");
    let parent = fs::symlink_metadata(directory).context("Cannot inspect the public ingress directory")?;
    ensure!(parent.is_dir() && parent.mode() & 0o777 == 0o700, "Public ingress directory must have mode 0700");
    let path = directory.join(SOCKET_NAME);
    // The owner-only directory protects the socket from the moment it is created.
    let listener = UnixListener::bind(&path).context("Cannot bind the public ingress socket")?;
    let created = fs::symlink_metadata(&path)?;
    let socket = SocketFile { path, device: created.dev(), inode: created.ino() };
    ensure!(created.uid() == parent.uid(), "The public ingress directory must belong to its serving account");
    fs::set_permissions(&socket.path, fs::Permissions::from_mode(0o600))?;
    Ok((listener, socket, created.uid()))
}

pub struct PublicIngress {
    socket: SocketFile,
    task: JoinHandle<()>,
    publication: Arc<Publication>,
    profile: watch::Sender<Option<Arc<Profile>>>,
}

impl PublicIngress {
    /// Bind explicitly for the one designated workspace and hostname. Starts unavailable.
    /// The member service owns this handle and starts the connector with its socket and hostname.
    pub fn bind(directory: &Path, hostname: &str, workspace: &str) -> Result<Self> {
        Self::bind_with(directory, hostname, workspace, |app, request| async move {
            if request.uri().path().starts_with(FORM_PREFIX) {
                serve_public_form(app, request).await
            } else if matches!(request.uri().path(), devmode_handoff::START | devmode_handoff::POLL) {
                devmode_handoff::public(app, request).await
            } else {
                member::serve(app, request).await
            }
        })
    }

    pub(crate) fn bind_with<F, Fut>(directory: &Path, hostname: &str, workspace: &str, dispatch: F) -> Result<Self>
    where
        F: Fn(Arc<App>, Request) -> Fut + Clone + Send + Sync + 'static,
        Fut: Future<Output = Response> + Send + 'static,
    {
        ensure!(valid_hostname(hostname), "Public ingress requires a lower-case DNS hostname");
        ensure!(is_id_of(workspace, Table::Workspaces), "Invalid public ingress workspace");
        let (listener, socket, uid) = bind_socket(directory)?;
        let (profile, receiver) = watch::channel(None);
        let publication = Arc::new(Publication { hostname: hostname.into(), workspace: workspace.into() });
        let ingress = Arc::new(Ingress {
            publication: publication.clone(),
            profile: receiver,
            limit: Mutex::default(),
            active: Arc::new(Semaphore::new(CONCURRENT)),
        });
        let task = tokio::spawn(serve(listener, uid, ingress, dispatch));
        Ok(Self { socket, task, publication, profile })
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket.path
    }

    pub fn hostname(&self) -> &str {
        &self.publication.hostname
    }

    /// H3 attaches only the enrolled home profile. Clear it before removing or locking the profile.
    /// The socket remains available to return a temporary-unavailable response.
    pub fn set_profile(&mut self, app: Option<Arc<App>>) {
        let previous = self.profile.borrow().clone();
        if let Some(previous) = previous {
            previous.accepting.store(false, Ordering::Release);
            drop(previous.transactions.write().unwrap());
        }
        self.profile.send_replace(app.map(|app| {
            let profile = Arc::new(Profile {
                app,
                publication: self.publication.clone(),
                accepting: AtomicBool::new(true),
                transactions: RwLock::new(()),
                devmode: Handoff::default(),
                devmode_shots: Default::default(),
            });
            *profile.app.public_forms.lock().unwrap() = Some(Arc::downgrade(&profile));
            profile
        }));
    }
}

impl Drop for PublicIngress {
    fn drop(&mut self) {
        self.set_profile(None);
        self.task.abort();
    }
}

impl Profile {
    pub(crate) fn enter(&self) -> Option<RwLockReadGuard<'_, ()>> {
        let transaction = self.transactions.read().unwrap();
        self.accepting.load(Ordering::Acquire).then_some(transaction)
    }

    pub(crate) fn workspace(&self) -> &str {
        &self.publication.workspace
    }

    pub(crate) fn origin(&self) -> String {
        format!("https://{}", self.publication.hostname)
    }

    pub(crate) fn publication_url(&self, workspace: &str, token: &str) -> Option<String> {
        (self.accepting.load(Ordering::Acquire) && workspace == self.publication.workspace && valid_form_token(token))
            .then(|| format!("https://{}{FORM_PREFIX}{token}", self.publication.hostname))
    }
}

fn valid_hostname(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        && matches!(url::Host::parse(host), Ok(url::Host::Domain(domain)) if domain == host)
}

async fn serve<F, Fut>(listener: UnixListener, uid: u32, ingress: Arc<Ingress>, dispatch: F)
where
    F: Fn(Arc<App>, Request) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            _ = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept(), if connections.len() < CONCURRENT * 4 => {
                let Ok((stream, _)) = accepted else {
                    time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                if !stream.peer_cred().is_ok_and(|peer| peer.uid() == uid) {
                    continue;
                }
                let (ingress, dispatch) = (ingress.clone(), dispatch.clone());
                connections.spawn(async move {
                    let started = Instant::now();
                    let deadline = started + DEADLINE;
                    let headers_due = started + HEADER_DEADLINE;
                    let Some(stream) = check_request_line(stream, headers_due).await else { return };
                    let service = service_fn(move |request| {
                        let (ingress, dispatch) = (ingress.clone(), dispatch.clone());
                        async move {
                            Ok::<_, std::convert::Infallible>(
                                ingress.handle(request.map(Body::new), deadline, dispatch).await
                            )
                        }
                    });
                    let conn = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(headers_due.saturating_duration_since(Instant::now()))
                        .max_headers(48)
                        .max_header_size(32 * 1024)
                        .max_buf_size(32 * 1024)
                        // A fresh HTTP/1 connection for every origin request.
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service);
                    // The request deadline produces the response. Bound the time to flush it as well.
                    let _ = time::timeout_at(deadline + Duration::from_secs(1), conn).await;
                });
            }
        }
    }
}

// http::Uri discards fragments when it parses an origin-form target. Reject those on the wire
// before handing the untouched line and the rest of the request to Hyper's HTTP parser.
async fn check_request_line(stream: UnixStream, until: Instant) -> Option<impl AsyncRead + AsyncWrite + Unpin> {
    let (read, mut write) = stream.into_split();
    let mut read = BufReader::new(read);
    let mut line = Vec::new();
    let bytes =
        time::timeout_at(until, (&mut read).take(REQUEST_LINE_LIMIT).read_until(b'\n', &mut line)).await.ok()?.ok()?;
    if bytes == 0 {
        return None;
    }
    let refusal: &[u8] = if bytes as u64 == REQUEST_LINE_LIMIT {
        b"HTTP/1.1 414 URI Too Long\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    } else if line.len() <= 2 || !line.ends_with(b"\r\n") || line.contains(&b'#') {
        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
    } else {
        return Some(io::join(std::io::Cursor::new(line).chain(read), write));
    };
    let _ = time::timeout_at(until, write.write_all(refusal)).await;
    None
}

#[derive(Default)]
struct Rate {
    minute: VecDeque<(Instant, IpAddr)>,
    addresses: HashMap<IpAddr, usize>,
}

impl Rate {
    /// A sliding minute. The hostname cap also bounds the number of entries even under IP churn.
    fn admit(&mut self, now: Instant, ip: IpAddr) -> std::result::Result<(), u64> {
        while self.minute.front().is_some_and(|(at, _)| now.duration_since(*at) >= MINUTE) {
            let (_, expired) = self.minute.pop_front().unwrap();
            let count = self.addresses.get_mut(&expired).unwrap();
            *count -= 1;
            if *count == 0 {
                self.addresses.remove(&expired);
            }
        }
        let host_retry = self.minute.front().filter(|_| self.minute.len() >= PER_HOSTNAME).map(|(at, _)| *at);
        let address_retry = if self.addresses.get(&ip).copied().unwrap_or_default() >= PER_ADDRESS {
            self.minute.iter().find(|(_, addr)| *addr == ip).map(|(at, _)| *at)
        } else {
            None
        };
        if let Some(at) = host_retry.max(address_retry) {
            let remaining = MINUTE - now.duration_since(at);
            return Err(remaining.as_secs() + u64::from(remaining.subsec_nanos() != 0));
        }
        self.minute.push_back((now, ip));
        *self.addresses.entry(ip).or_default() += 1;
        Ok(())
    }
}

struct Ingress {
    publication: Arc<Publication>,
    profile: watch::Receiver<Option<Arc<Profile>>>,
    limit: Mutex<Rate>,
    active: Arc<Semaphore>,
}

impl Ingress {
    async fn handle<F, Fut>(&self, mut request: Request, deadline: Instant, dispatch: F) -> Response
    where
        F: FnOnce(Arc<App>, Request) -> Fut,
        Fut: Future<Output = Response>,
    {
        if single_header(request.headers(), &header::HOST) != Some(self.publication.hostname.as_str()) {
            return reply(StatusCode::MISDIRECTED_REQUEST, None);
        }
        let uri = request.uri();
        let path = uri.path();
        if uri.scheme().is_some()
            || uri.authority().is_some()
            || !path.starts_with('/')
            || path.starts_with("//")
            || path.bytes().any(|b| matches!(b, b'%' | b'\\') || !b.is_ascii())
            || path.split('/').any(|part| matches!(part, "." | ".."))
        {
            return reply(StatusCode::BAD_REQUEST, None);
        }
        let handoff =
            request.method() == Method::POST && matches!(path, devmode_handoff::START | devmode_handoff::POLL);
        let member = member::body_limit(request.method(), uri);
        if uri.query().is_some() && member.is_none() {
            return reply(StatusCode::BAD_REQUEST, None);
        }
        let cap = if let Some(cap) = member {
            cap
        } else if handoff {
            devmode_handoff::BODY_LIMIT
        } else if path.strip_prefix(FORM_PREFIX).is_some_and(valid_form_token) {
            match *request.method() {
                Method::GET => 0,
                Method::POST => FORM_BODY_LIMIT,
                _ => return reply(StatusCode::NOT_FOUND, None),
            }
        } else {
            return reply(StatusCode::NOT_FOUND, None);
        };
        let Some(client) = single_header(request.headers(), &CLIENT_IP).and_then(|ip| ip.parse::<IpAddr>().ok()) else {
            return reply(StatusCode::BAD_REQUEST, None);
        };
        let client = client.to_canonical();
        let headers = request.headers();
        if headers.contains_key(header::CONTENT_ENCODING) {
            return reply(StatusCode::UNSUPPORTED_MEDIA_TYPE, None);
        }
        if (headers.contains_key(header::TRANSFER_ENCODING)
            && !single_header(headers, &header::TRANSFER_ENCODING)
                .is_some_and(|coding| coding.eq_ignore_ascii_case("chunked")))
            || headers.get_all(header::CONTENT_TYPE).iter().nth(1).is_some()
        {
            return reply(StatusCode::BAD_REQUEST, None);
        }
        if request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|length| length.to_str().ok()?.parse::<u64>().ok())
            .is_some_and(|length| length > cap as u64)
        {
            return reply(StatusCode::PAYLOAD_TOO_LARGE, None);
        }
        let mut profile = self.profile.clone();
        let Some(current) = profile.borrow_and_update().clone() else {
            return unavailable();
        };
        let Ok(permit) = self.active.clone().try_acquire_owned() else {
            return reply(StatusCode::TOO_MANY_REQUESTS, Some(1));
        };
        if let Err(after) = self.limit.lock().unwrap().admit(Instant::now(), client) {
            return reply(StatusCode::TOO_MANY_REQUESTS, Some(after));
        }
        // Identity travels as a Rust value. Only a Dev mode controller receives its own
        // Origin and bearer headers, and their spelling and uniqueness are checked there.
        let mut forwarded = HeaderMap::new();
        for name in [header::CONTENT_TYPE, header::ORIGIN, header::AUTHORIZATION, member::SHOT_PROOF] {
            if name == header::CONTENT_TYPE
                || (name == member::SHOT_PROOF && path == member::SHOT)
                || (name != member::SHOT_PROOF && (member.is_some() || handoff))
            {
                for value in request.headers().get_all(&name) {
                    forwarded.append(name.clone(), value.clone());
                }
            }
        }
        *request.headers_mut() = forwarded;

        let admit =
            Arc::new(Admitted { profile: current.clone(), live: AtomicBool::new(true), deadline, _permit: permit });
        let _cancel = CancelOnDrop(admit.clone());
        let context = RequestContext { admit, client };
        let body = std::mem::take(request.body_mut());
        let mut answer = tokio::select! {
            biased;
            _ = profile.changed() => unavailable(),
            result = time::timeout_at(deadline, to_bytes(body, cap)) => {
                let bytes = match result {
                    Err(_) => return reply(StatusCode::REQUEST_TIMEOUT, None),
                    Ok(Ok(bytes)) => bytes,
                    Ok(Err(e)) if e.source().is_some_and(|cause| cause.is::<LengthLimitError>()) => {
                        return reply(StatusCode::PAYLOAD_TOO_LARGE, None);
                    }
                    Ok(Err(_)) => return reply(StatusCode::BAD_REQUEST, None),
                };
                if context.enter().is_none() {
                    return unavailable();
                }
                *request.body_mut() = Body::from(bytes);
                request.extensions_mut().insert(context);
                tokio::select! {
                    biased;
                    _ = profile.changed() => unavailable(),
                    result = time::timeout_at(deadline, dispatch(current.app.clone(), request)) => {
                        result.unwrap_or_else(|_| reply(StatusCode::GATEWAY_TIMEOUT, None))
                    }
                }
            }
        };
        answer.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        answer
    }
}

fn single_header<'a>(headers: &'a HeaderMap, name: &HeaderName) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

pub(crate) fn unavailable() -> Response {
    reply(StatusCode::SERVICE_UNAVAILABLE, Some(5))
}

fn reply(status: StatusCode, retry_after: Option<u64>) -> Response {
    let mut response = (status, [(header::CACHE_CONTROL, "no-store")]).into_response();
    if let Some(seconds) = retry_after {
        response.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    }
    response
}

#[cfg(test)]
pub(crate) mod tests;
