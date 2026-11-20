//! The fetch behind a preview, as today's action makes it with undici's `fetch` (linkPreview.ts:67-96,
//! undici 7.29.1 on Node 24): the name is looked up once, every address it gives must be public, and
//! the connection goes to the first of them, so a second lookup cannot send it somewhere else. The
//! request is the one undici sends, the response is refused unless it is a 2xx HTML page, and the body
//! is decoded as undici decodes it, then cut and read as text as the action does.
//!
//! What the cut keeps depends on how the bytes arrive, here as today: the body is read in pieces and
//! the piece that would take it past 512 000 bytes is dropped with the rest. A page that size or
//! smaller is always read whole.

use std::future::Future;
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::{bail, Context as _};
use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};
use bytes::Bytes;
use flate2::{Decompress, FlushDecompress, Status};
use http_body_util::{BodyExt, Empty};
use hyper::client::conn::http1;
use hyper::header::{HeaderMap, CONTENT_ENCODING, CONTENT_TYPE};
use hyper_util::rt::TokioIo;
use krnl_core::AppResult;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio_rustls::rustls::{self, pki_types::ServerName};
use tokio_rustls::TlsConnector;
use url::{Position, Url};

use super::{plain, public_address, MAX_HTML};

/// How long the page has to arrive, from connecting to its last byte. TS: linkPreview.ts:81
const TIME: Duration = Duration::from_secs(5);
/// The most content codings a response may name. undici lib/web/fetch/index.js:2235
const MAX_CODINGS: usize = 5;
/// The size of the buffer Node's zlib writes into (`zlib.constants.Z_DEFAULT_CHUNK`).
const ZLIB_CHUNK: usize = 16 * 1024;

/// TLS as Node sets it up for undici: TLS 1.2 or 1.3, offering only HTTP/1.1 (undici
/// lib/core/connect.js, `allowH2` off), and the certificate checked against Mozilla's roots, the
/// list Node ships and webpki-roots carries.
pub(in crate::functions) static TLS: LazyLock<TlsConnector> =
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

/// The page at `url`, as text. TS: linkPreview.ts:67
pub(super) fn page(url: &Url) -> AppResult<String> {
    let addresses = lookup(url.host_str().unwrap_or_default())?;
    if addresses.is_empty() || addresses.iter().any(|a| !public_address(&a.to_string())) {
        return Err(plain("Link does not resolve to a public address"));
    }
    // TS: linkPreview.ts:97, every failure from here on is this one.
    let body = run(read(url, addresses[0], TIME, &TLS)).map_err(|_| plain("No page preview available"))?;
    Ok(text(&body))
}

/// Every address `name` resolves to, in the order the system's resolver gives them, as
/// `dns.lookup(name, { all: true })` gives them: both ask getaddrinfo for stream sockets, and both
/// answer an address itself without asking. A failure is worded as Node words a name it cannot
/// find; Node names a temporary one `EAI_AGAIN` instead, which is not told apart here.
fn lookup(name: &str) -> AppResult<Vec<IpAddr>> {
    match (name, 0).to_socket_addrs() {
        Ok(found) => Ok(found.map(|a| a.ip()).collect()),
        Err(_) => Err(plain(&format!("getaddrinfo ENOTFOUND {name}"))),
    }
}

/// Runs the fetch on a runtime of its own. An action runs on a thread of its own (rpc.rs and
/// scheduler.rs), outside any runtime's tasks, so it may wait here.
fn run<T>(work: impl Future<Output = anyhow::Result<T>>) -> anyhow::Result<T> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(work)
}

/// The body of the page at `url`, fetched from `address` within `time`, decoded and cut.
/// TS: linkPreview.ts:73-95
async fn read(url: &Url, address: IpAddr, time: Duration, tls: &TlsConnector) -> anyhow::Result<Vec<u8>> {
    tokio::time::timeout(time, async {
        let port = url.port_or_known_default().context("a link with no port")?;
        let tcp = TcpStream::connect(SocketAddr::new(address, port)).await?;
        if url.scheme() == "https" {
            exchange(tls.connect(server_name(url)?, tcp).await?, url).await
        } else {
            exchange(tcp, url).await
        }
    })
    .await?
}

/// The name the certificate must carry. Node matches it without a final dot (tls.js
/// `checkServerIdentity`), and sends none for an address.
fn server_name(url: &Url) -> anyhow::Result<ServerName<'static>> {
    let host = url.host_str().context("a link with no host")?;
    Ok(ServerName::try_from(host.strip_suffix('.').unwrap_or(host).to_owned())?)
}

async fn exchange<S>(stream: S, url: &Url) -> anyhow::Result<Vec<u8>>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    // It stops with the runtime, when the page has been read.
    tokio::spawn(connection);
    let response = sender.send_request(request(url)?).await?;
    let status = response.status().as_u16();
    // TS: linkPreview.ts:84. A redirect is a response like any other (`redirect: 'manual'`).
    if !(200..=299).contains(&status) || !contains(&joined(response.headers(), CONTENT_TYPE), b"text/html") {
        bail!("not a page");
    }
    // TS: linkPreview.ts:86. undici gives these two no body at all.
    if status == 204 || status == 205 {
        bail!("no body");
    }
    let mut decoding = decoding(&joined(response.headers(), CONTENT_ENCODING))?;
    let mut body = response.into_body();
    let mut kept = Vec::new();
    // TS: linkPreview.ts:89-95
    while let Some(frame) = body.frame().await {
        let Ok(data) = frame?.into_data() else { continue };
        for piece in decoding.write(&data)? {
            if kept.len() + piece.len() > MAX_HTML {
                return Ok(kept);
            }
            kept.extend_from_slice(&piece);
        }
    }
    Ok(kept)
}

/// The request undici's `fetch` sends for today's call: the two headers the action sets, between
/// undici's own, in its order and spelling (seen on the wire with undici 7.29.1). TS: linkPreview.ts:80
fn request(url: &Url) -> anyhow::Result<hyper::Request<Empty<Bytes>>> {
    let host = url.host_str().context("a link with no host")?;
    let authority = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    // undici lib/web/fetch/index.js:1523
    let encodings = if url.scheme() == "https" { "br, gzip, deflate" } else { "gzip, deflate" };
    Ok(hyper::Request::get(&url[Position::BeforePath..Position::AfterQuery])
        .header("host", authority)
        .header("connection", "keep-alive")
        .header("accept", "text/html")
        .header("user-agent", "AtlasLinkPreview/1.0")
        .header("accept-language", "*")
        .header("sec-fetch-mode", "cors")
        .header("accept-encoding", encodings)
        .body(Empty::new())?)
}

/// Every value of a header, joined with ", ", as `headers.get` gives them. A value is bytes here
/// and Latin-1 text there, one character a byte, so a byte search finds what `includes` finds.
fn joined(headers: &HeaderMap, name: hyper::header::HeaderName) -> Vec<u8> {
    let values: Vec<&[u8]> = headers.get_all(name).iter().map(|v| v.as_bytes()).collect();
    values.join(&b", "[..])
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// The page as text, as `new TextDecoder().decode(..)` reads it: UTF-8 with a leading byte order
/// mark dropped and each bad sequence read as U+FFFD. TS: linkPreview.ts:96
fn text(body: &[u8]) -> String {
    String::from_utf8_lossy(body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body)).into_owned()
}

/// How the body is decoded, from its Content-Encoding: the codings undone last first. A coding
/// undici does not know, an empty one among them, means the body is read as it came; more than
/// five is a failure. undici lib/web/fetch/index.js:2226-2270
///
/// undici also knows `zstd` (Node 24 has it), which it never asks for; here it is a coding not
/// known, and such a body is read as it came.
fn decoding(header: &[u8]) -> anyhow::Result<Decoding> {
    if header.is_empty() {
        return Ok(Decoding(Vec::new()));
    }
    let names: Vec<&[u8]> = header.split(|&b| b == b',').collect();
    if names.len() > MAX_CODINGS {
        bail!("too many content-encodings in response: {}, maximum allowed is {MAX_CODINGS}", names.len());
    }
    let mut stages = Vec::new();
    for name in names.iter().rev() {
        let coding = match &latin1_trim(name).to_ascii_lowercase()[..] {
            b"gzip" | b"x-gzip" => Coding::Gzip(None),
            b"deflate" => Coding::Deflate(None),
            b"br" => Coding::Brotli(Box::new(BrotliState::new(
                StandardAlloc::default(),
                StandardAlloc::default(),
                StandardAlloc::default(),
            ))),
            _ => return Ok(Decoding(Vec::new())),
        };
        stages.push(Stage { coding, out: vec![0; ZLIB_CHUNK], offset: 0, ended: false });
    }
    Ok(Decoding(stages))
}

/// JavaScript's `trim` on a Latin-1 string: the white space it drops that Latin-1 has.
fn latin1_trim(b: &[u8]) -> &[u8] {
    let space = |c: &u8| matches!(c, b'\t' | b'\n' | 0x0B | 0x0C | b'\r' | b' ' | 0xA0);
    let start = b.iter().position(|c| !space(c)).unwrap_or(b.len());
    let end = b.iter().rposition(|c| !space(c)).map_or(start, |i| i + 1);
    &b[start..end]
}

/// The decoders a body goes through in turn, as undici pipes it through Node's.
struct Decoding(Vec<Stage>);

impl Decoding {
    /// The pieces of decoded body that `data` gives, in order.
    fn write(&mut self, data: &[u8]) -> anyhow::Result<Vec<Vec<u8>>> {
        let mut pieces = vec![data.to_vec()];
        for stage in &mut self.0 {
            let mut next = Vec::new();
            for piece in &pieces {
                stage.write(piece, &mut next)?;
            }
            pieces = next;
        }
        Ok(pieces)
    }
}

/// One of Node's decompressing streams, with the lenient flush undici asks for (`Z_SYNC_FLUSH`,
/// `BROTLI_OPERATION_FLUSH`), so a body cut short is decoded as far as it goes and is not a failure.
/// It writes into a 16 KiB buffer and hands on what each step wrote, a new buffer once one is full,
/// as node:zlib does. Once its stream has ended, anything more is dropped.
struct Stage {
    coding: Coding,
    out: Vec<u8>,
    offset: usize,
    ended: bool,
}

enum Coding {
    /// `zlib.createGunzip`, made on the first byte.
    Gzip(Option<Decompress>),
    /// undici's `createInflate`: zlib's format if the first byte says so, raw deflate if not.
    Deflate(Option<Decompress>),
    Brotli(Box<BrotliState<StandardAlloc, StandardAlloc, StandardAlloc>>),
}

impl Stage {
    fn write(&mut self, mut input: &[u8], pieces: &mut Vec<Vec<u8>>) -> anyhow::Result<()> {
        if self.ended || input.is_empty() {
            return Ok(());
        }
        loop {
            let room = &mut self.out[self.offset..];
            let (used, made, done) = match &mut self.coding {
                Coding::Gzip(z) => {
                    let z = z.get_or_insert_with(|| Decompress::new_gzip(15));
                    let (mut used, mut made, mut status) = inflate(z, input, room)?;
                    // node_zlib.cc: what follows a gzip member is another one, unless it starts with
                    // a zero byte, which is padding. So a member's end is not the stream's: the next
                    // may come with the next piece, and only input left over ends it.
                    while status == Status::StreamEnd && used < input.len() && input[used] != 0 {
                        *z = Decompress::new_gzip(15);
                        let (u, m, s) = inflate(z, &input[used..], &mut room[made..])?;
                        (used, made, status) = (used + u, made + m, s);
                    }
                    (used, made, false)
                }
                Coding::Deflate(z) => {
                    let z = z.get_or_insert_with(|| Decompress::new((input[0] & 0x0F) == 0x08));
                    let (used, made, status) = inflate(z, input, room)?;
                    (used, made, status == Status::StreamEnd)
                }
                Coding::Brotli(state) => {
                    let (mut available_in, mut input_offset) = (input.len(), 0);
                    let (mut available_out, mut output_offset, mut total) = (room.len(), 0, 0);
                    let result = BrotliDecompressStream(
                        &mut available_in,
                        &mut input_offset,
                        input,
                        &mut available_out,
                        &mut output_offset,
                        room,
                        &mut total,
                        state,
                    );
                    if matches!(result, BrotliResult::ResultFailure) {
                        bail!("Decompression failed");
                    }
                    (input_offset, output_offset, matches!(result, BrotliResult::ResultSuccess))
                }
            };
            if made > 0 {
                pieces.push(self.out[self.offset..self.offset + made].to_vec());
            }
            self.offset += made;
            input = &input[used..];
            let full = self.offset == ZLIB_CHUNK;
            if full {
                self.offset = 0;
            }
            if done {
                self.ended = true;
            }
            // node:zlib processCallback: a full buffer means more may be waiting; input left over with
            // room to spare means the stream has ended.
            if full && !self.ended {
                continue;
            }
            if !input.is_empty() {
                self.ended = true;
            }
            return Ok(());
        }
    }
}

/// One step of zlib's inflate: input used, output made, and how it stands.
fn inflate(z: &mut Decompress, input: &[u8], out: &mut [u8]) -> anyhow::Result<(usize, usize, Status)> {
    let (before_in, before_out) = (z.total_in(), z.total_out());
    let status = z.decompress(input, out, FlushDecompress::Sync)?;
    Ok(((z.total_in() - before_in) as usize, (z.total_out() - before_out) as usize, status))
}

#[cfg(test)]
mod tests;
