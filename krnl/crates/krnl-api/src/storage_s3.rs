//! Stored files' bytes in an S3-compatible bucket (Cloudflare R2, AWS S3, MinIO), for a hosted core.
//!
//! The bytes still arrive in the store first, in the same write as their `_storage` row (storage.rs), so
//! quotas, claims and rollbacks work as they always have. Once that write has committed, the offloader
//! (`storage::offload_pass`) copies them to `{prefix}/{storage_id}` in the bucket and, in a write of its
//! own, notes where they went (`blobObjects`) and drops the local chunks. A removal notes the object to
//! delete (`blobDeletes`) in the removing write, and the offloader deletes it after that write commits.
//! The bucket is never touched inside a store transaction.
//!
//! Requests are signed with AWS Signature Version 4 (hmac + sha2, no SDK) and sent over hyper, the client
//! `outbound` already uses, with TLS for `https:` endpoints. Plain `http:` is allowed for a bucket on a
//! private network or a test's mock.
//!
//! # Isolation
//!
//! A client is installed for one app's database (`register`) and is found again only by that database
//! and its exact bucket name (`client_for`): there is no fallback client. Every object key a client is
//! asked to read, write, inspect or delete must lie strictly inside its configured prefix (`check_key`):
//! no empty key, no leading or doubled slash, no `.` or `..` segment, no control character, and nothing
//! outside `{prefix}/`. So a row naming another workspace's object, or another bucket, is refused.

use std::collections::HashMap;
use std::future::Future;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use hmac::{Hmac, Mac};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use sha2::{Digest, Sha256};
use tokio::net::TcpStream;
use tokio_rustls::rustls::{self, pki_types::ServerName};
use tokio_rustls::TlsConnector;
use url::Url;
use zeroize::Zeroizing;

/// The SHA-256 of an empty payload, as SigV4 names it.
pub const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/// Files above this go up in parts (S3 multipart upload), so the offloader never holds more than one
/// part in memory. S3 needs parts of at least 5 MiB, except the last.
pub const MULTIPART_THRESHOLD: u64 = 64 * 1024 * 1024;
pub const PART_BYTES: u64 = 16 * 1024 * 1024;
/// The longest one exchange with the bucket may take, from connecting to the last byte read.
const TIMEOUT: Duration = Duration::from_secs(120);
const FULL_TRANSFER_BYTES_PER_SECOND: u64 = 1024 * 1024;
const FULL_TRANSFER_CAP: Duration = Duration::from_secs(24 * 60 * 60);
/// The most a response body read into memory may hold (an error document or a ranged read).
const MAX_RESPONSE: usize = 64 * 1024 * 1024;
/// The longest a response body may go without a byte arriving.
pub(crate) const IDLE: Duration = Duration::from_secs(30);
/// The longest object key the core makes or follows.
const MAX_KEY: usize = 1024;
/// How long to wait before each new try of a part of a multipart upload, or of its completion, that
/// failed in a way that may pass: a 5xx or 429 answer, or no answer at all. Sending a part again replaces
/// it, so one bad moment no longer throws away every part already sent. Tests wait no time.
#[cfg(not(test))]
const PART_RETRY_DELAYS: [Duration; 3] = [Duration::from_millis(500), Duration::from_secs(2), Duration::from_secs(8)];
#[cfg(test)]
const PART_RETRY_DELAYS: [Duration; 3] = [Duration::ZERO; 3];

/// Whether an answer with `status` may be different if the same request is sent again.
fn transient(status: u16) -> bool {
    status >= 500 || status == 429
}

/// Whether `prefix` is a usable object prefix: empty, or slash-separated plain segments.
fn check_prefix(prefix: &str) -> Result<()> {
    if prefix.is_empty() {
        return Ok(());
    }
    ensure!(prefix.len() <= 512, "KRNL_S3_PREFIX is too long");
    ensure!(
        !prefix.chars().any(char::is_control) && prefix.split('/').all(|s| !s.is_empty() && s != "." && s != ".."),
        "KRNL_S3_PREFIX {prefix:?} must be plain segments separated by single slashes"
    );
    Ok(())
}

/// Where stored files' bytes go: `KRNL_BLOB_BACKEND=s3` and the `KRNL_S3_*` settings.
#[derive(Clone)]
pub struct S3Config {
    /// `https://<account>.r2.cloudflarestorage.com`, `https://s3.<region>.amazonaws.com`, ...
    pub endpoint: Url,
    pub bucket: String,
    /// Prepended to each object's key, without leading or trailing slashes.
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    /// R2 takes `auto`.
    pub region: String,
    /// Files above this size go up in parts of `part_bytes`.
    pub multipart_threshold: u64,
    pub part_bytes: u64,
    /// `KRNL_S3_LEGACY_BUCKET`: the operator's word that the rows today's hosted backend made
    /// (`store: "r2"`, which name a key and no bucket) are in this very bucket. Without it no such row is
    /// read from this bucket (`legacy_object`): a row is never pointed into a bucket on a guess.
    pub legacy_bucket: Option<String>,
}

impl std::fmt::Debug for S3Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint.as_str())
            .field("bucket", &self.bucket)
            .field("prefix", &self.prefix)
            .field("region", &self.region)
            .field("access_key_id", &"<set>")
            .field("secret_access_key", &"<set>")
            .finish()
    }
}

impl S3Config {
    /// The configuration in `env`: None when `KRNL_BLOB_BACKEND` is unset or `sqlite`, the store's own
    /// encrypted chunks, as on the desktop. Any other backend name, or `s3` with a setting missing, fails.
    pub fn from_env(env: impl Fn(&str) -> Option<String>) -> Result<Option<S3Config>> {
        let get = |name: &str| env(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        match get("KRNL_BLOB_BACKEND").as_deref().map(str::to_ascii_lowercase).as_deref() {
            None | Some("sqlite") => return Ok(None),
            Some("s3") | Some("r2") => {}
            Some(other) => bail!("KRNL_BLOB_BACKEND must be sqlite or s3, not {other:?}"),
        }
        let need = |name: &str| get(name).with_context(|| format!("KRNL_BLOB_BACKEND=s3 needs {name}"));
        let endpoint = Url::parse(&need("KRNL_S3_ENDPOINT")?).context("KRNL_S3_ENDPOINT is not a URL")?;
        ensure!(matches!(endpoint.scheme(), "https" | "http"), "KRNL_S3_ENDPOINT must be an http(s) URL");
        ensure!(endpoint.host_str().is_some(), "KRNL_S3_ENDPOINT has no host");
        ensure!(endpoint.query().is_none(), "KRNL_S3_ENDPOINT must not have a query");
        let bucket = need("KRNL_S3_BUCKET")?;
        ensure!(
            (3..=63).contains(&bucket.len())
                && bucket.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.'),
            "KRNL_S3_BUCKET is not a bucket name"
        );
        let prefix = get("KRNL_S3_PREFIX").unwrap_or_default().trim_matches('/').to_owned();
        check_prefix(&prefix)?;
        let legacy_bucket = get("KRNL_S3_LEGACY_BUCKET");
        if let Some(legacy) = &legacy_bucket {
            ensure!(
                *legacy == bucket,
                "KRNL_S3_LEGACY_BUCKET ({legacy:?}) must name KRNL_S3_BUCKET: legacy files are read only from the configured bucket"
            );
        }
        Ok(Some(S3Config {
            endpoint,
            bucket,
            prefix,
            access_key_id: need("KRNL_S3_ACCESS_KEY_ID")?,
            secret_access_key: need("KRNL_S3_SECRET_ACCESS_KEY")?,
            region: get("KRNL_S3_REGION").unwrap_or_else(|| "auto".into()),
            multipart_threshold: MULTIPART_THRESHOLD,
            part_bytes: PART_BYTES,
            legacy_bucket,
        }))
    }
}

/// One bucket, as the core reaches it.
pub struct S3Client {
    pub config: S3Config,
}

/// Borrowed credentials for signing S3 requests.
pub struct S3SigningKey<'a> {
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    pub region: &'a str,
}

impl S3SigningKey<'_> {
    /// The headers one request to `url` is sent with, signed: Host, the payload's hash, the time,
    /// `extra`, and Authorization.
    pub fn signed_headers(
        &self,
        method: &str,
        url: &Url,
        extra: &[(&str, String)],
        payload_sha256: &str,
        amz_date: &str,
    ) -> Vec<(String, String)> {
        let (canonical_uri, canonical_query) = (url.path(), url.query().unwrap_or_default());
        let host = match url.port() {
            Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
            None => url.host_str().unwrap_or_default().to_owned(),
        };
        let mut headers: Vec<(String, String)> = vec![
            ("host".into(), host),
            ("x-amz-content-sha256".into(), payload_sha256.into()),
            ("x-amz-date".into(), amz_date.into()),
        ];
        headers.extend(extra.iter().map(|(n, v)| (n.to_ascii_lowercase(), v.trim().to_owned())));
        headers.sort();
        let canonical = canonical_request(method, canonical_uri, canonical_query, &headers, payload_sha256);
        let names = headers.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(";");
        let date = &amz_date[..8];
        let scope = format!("{date}/{}/s3/aws4_request", self.region);
        let to_sign = string_to_sign(amz_date, &scope, &canonical);
        let signature = signature(self.secret_access_key, date, self.region, "s3", &to_sign);
        headers.push((
            "authorization".into(),
            format!(
                "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={names}, Signature={signature}",
                self.access_key_id
            ),
        ));
        headers
    }
}

/// The object store client of each app's database, by the database's path as SQLite names it. A read
/// that has only the store (storage.rs `read_range`) finds its own app's client here, and only when the
/// bucket it was asked for is that client's bucket exactly.
static CLIENTS: LazyLock<RwLock<HashMap<PathBuf, Arc<S3Client>>>> = LazyLock::new(Default::default);

/// Make `client` the one reads of the database at `db` go through.
pub fn register(db: &Path, client: Arc<S3Client>) {
    CLIENTS.write().unwrap_or_else(|e| e.into_inner()).insert(db.to_owned(), client);
}

/// The client the database at `db` was given, if its bucket is `bucket` exactly. No other client is
/// ever used: an object in another bucket is not this workspace's to read.
pub fn client_for(db: Option<&Path>, bucket: &str) -> Result<Arc<S3Client>> {
    let client = db
        .and_then(|db| CLIENTS.read().unwrap_or_else(|e| e.into_inner()).get(db).cloned())
        .context("this file's bytes are in an object store this core is not configured for (KRNL_BLOB_BACKEND=s3)")?;
    ensure!(
        client.config.bucket == bucket,
        "this file's bytes are in another bucket than the one this core is configured for"
    );
    Ok(client)
}

/// One object a listing found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub key: String,
    pub size: u64,
    pub last_modified: Option<jiff::Timestamp>,
}

/// An answer from the bucket, read whole.
#[derive(Debug)]
pub struct S3Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl S3Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    fn error(&self, what: &str) -> anyhow::Error {
        let text = String::from_utf8_lossy(&self.body[..self.body.len().min(512)]).into_owned();
        anyhow::anyhow!("object store {what} failed with {}: {}", self.status, xml_value(&text, "Code").unwrap_or(text))
    }
}

/// The text of the first `<tag>` in `xml`, entities decoded, which is all an S3 answer is read for.
fn xml_value(xml: &str, tag: &str) -> Option<String> {
    let start = xml.find(&format!("<{tag}>"))? + tag.len() + 2;
    let end = start + xml[start..].find(&format!("</{tag}>"))?;
    Some(xml_unescape(&xml[start..end]))
}

/// Every `<tag>...</tag>` block's inner text in `xml`, in order.
fn xml_blocks<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(at) = rest.find(&open) {
        let inner = &rest[at + open.len()..];
        let Some(end) = inner.find(&close) else { break };
        out.push(&inner[..end]);
        rest = &inner[end + close.len()..];
    }
    out
}

/// `s` with XML's five named entities and its numeric character references (`&#39;`, `&#x27;`, which
/// MinIO and others send for a quote in a key or an ETag) decoded, in one pass, so a decoded `&` never
/// starts another entity. Anything else after a `&` is kept as it is.
fn xml_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        // Look for the `;` only where a reference could end: searching the whole rest for every `&`
        // made a long run of `&` with no `;` take quadratic time.
        let decoded = after.bytes().take(11).position(|b| b == b';').and_then(|end| {
            let name = &after[..end];
            let c = match name {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "amp" => Some('&'),
                _ => {
                    let number = name.strip_prefix('#')?;
                    let code = match number.strip_prefix(['x', 'X']) {
                        Some(hex) if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) => {
                            u32::from_str_radix(hex, 16).ok()
                        }
                        None if !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()) => number.parse().ok(),
                        _ => None,
                    };
                    code.and_then(char::from_u32)
                }
            };
            c.map(|c| (c, end))
        });
        match decoded {
            Some((c, end)) => {
                out.push(c);
                rest = &after[end + 1..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `xml` without its comments (`<!-- ... -->`), so no element inside one is taken for a real one. A
/// comment left open, or any other markup declaration, CDATA section or processing instruction (none of
/// which an object store's answer holds), is refused rather than read around.
pub(crate) fn without_xml_comments(xml: &str) -> Result<String> {
    let mut out = String::with_capacity(xml.len());
    let mut rest = xml;
    while let Some(at) = rest.find("<!--") {
        out.push_str(&rest[..at]);
        let end = rest[at + 4..].find("-->").context("an XML answer has a comment that is never closed")?;
        rest = &rest[at + 4 + end + 3..];
    }
    out.push_str(rest);
    ensure!(!out.contains("<!") && !out.contains("<?"), "an XML answer holds markup an object store never sends");
    Ok(out)
}

fn listing_xml(xml: &str) -> Result<String> {
    let xml = xml.trim_start();
    let body = xml.strip_prefix("<?xml").and_then(|t| t.split_once("?>")).map_or(xml, |(_, after)| after);
    without_xml_comments(body)
}

/// A CompleteMultipartUpload answer that says it completed: S3 can answer 200 and then put an error
/// document in the body, so the body must be exactly one `<CompleteMultipartUploadResult>` element (after
/// an optional XML declaration, comments set aside), holding no error and a non-empty `<ETag>` outside
/// any comment.
pub(crate) fn check_completed(status: u16, body: &[u8]) -> Result<()> {
    ensure!(status / 100 == 2, "object store multipart completion failed with {status}");
    let text = std::str::from_utf8(body).context("the object store's multipart completion is not UTF-8")?;
    let mut doc = text.trim();
    if doc.starts_with("<?xml") {
        let end = doc.find("?>").context("the object store's multipart completion has a broken XML declaration")?;
        doc = doc[end + 2..].trim_start();
    }
    let uncommented = without_xml_comments(doc)?;
    let doc = uncommented.trim();
    if doc.contains("<Error>") || doc.contains("<Error ") {
        bail!(
            "object store multipart completion failed: {}",
            xml_value(doc, "Code").unwrap_or_else(|| "an error document".into())
        );
    }
    const ROOT: &str = "CompleteMultipartUploadResult";
    let open = doc
        .strip_prefix('<')
        .and_then(|d| d.strip_prefix(ROOT))
        .filter(|rest| rest.starts_with('>') || rest.starts_with(char::is_whitespace))
        .context("the object store's multipart completion is not a CompleteMultipartUploadResult")?;
    let inner_start = open.find('>').context("the multipart completion's root element is not closed")? + 1;
    let inner = open[inner_start..]
        .strip_suffix(&format!("</{ROOT}>"))
        .context("the object store's multipart completion does not end with its result")?;
    ensure!(
        !inner.contains(&format!("<{ROOT}")) && !inner.contains(&format!("</{ROOT}>")),
        "the object store's multipart completion holds more than one result"
    );
    let etag = xml_value(inner, "ETag").context("the object store's multipart completion named no ETag")?;
    ensure!(
        !etag.trim().trim_matches('"').trim().is_empty() && !etag.contains('<'),
        "the object store's multipart completion named an empty ETag"
    );
    Ok(())
}

/// Checks a 206 answer's `Content-Range` is exactly `bytes start-end/total` for the bytes asked for: the
/// span is the one requested, well formed (`start <= end < total`), the object's `total` the size this
/// core recorded for it (`size`, when it knows one: an object of another size is another object, whatever
/// bytes this span holds), and, when the body's length is known (`got`), that many bytes.
pub(crate) fn check_content_range(
    header: Option<&str>,
    start: u64,
    end: u64,
    got: Option<usize>,
    size: Option<u64>,
) -> Result<()> {
    let range = header.context("a ranged download had no Content-Range")?;
    let bad = || format!("a ranged download had a Content-Range of {range:?}");
    let (span, total) = range.trim().strip_prefix("bytes ").and_then(|r| r.split_once('/')).with_context(bad)?;
    let (from, to) = span.split_once('-').with_context(bad)?;
    let number = |t: &str| -> Result<u64> {
        ensure!(!t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()), "{}", bad());
        Ok(t.parse()?)
    };
    let (from, to, total) = (number(from)?, number(to)?, number(total)?);
    ensure!(from <= to && to < total, "{}: its span is not inside the object", bad());
    if let Some(size) = size {
        ensure!(
            total == size,
            "the object store holds {total} bytes for an object recorded as {size}: the object changed"
        );
    }
    ensure!(
        from == start && to == end,
        "the object store sent bytes {from}-{to} for a request of {start}-{end}: the object changed"
    );
    if let Some(got) = got {
        ensure!(
            u64::try_from(got).ok() == Some(to - from + 1),
            "a ranged download had {got} bytes for a Content-Range of {} bytes",
            to - from + 1
        );
    }
    Ok(())
}

impl S3Client {
    pub fn new(config: S3Config) -> S3Client {
        S3Client { config }
    }

    /// The object key for a stored file: `{prefix}/{storage_id}`, so a core moved to another host reads
    /// the same objects without moving them.
    pub fn object_key(&self, storage_id: &str) -> String {
        if self.config.prefix.is_empty() {
            storage_id.to_owned()
        } else {
            format!("{}/{storage_id}", self.config.prefix)
        }
    }

    /// The object a legacy row (`store: "r2"`, today's hosted backend) names, when it may be read from
    /// this bucket: only once the operator has bound legacy rows to this bucket (`legacy_bucket`,
    /// `KRNL_S3_LEGACY_BUCKET`), whatever bucket the row itself names (a row's own word is never enough:
    /// it came over with the data); its own `bucket`, if it names one, is this one too; and its key lies
    /// inside this client's prefix.
    pub fn legacy_object(&self, row_bucket: Option<&str>, key: &str) -> Result<String> {
        ensure!(
            self.config.legacy_bucket.as_deref() == Some(self.config.bucket.as_str()),
            "this file was stored by the hosted backend: set KRNL_S3_LEGACY_BUCKET to the bucket it is in to read it"
        );
        if let Some(bucket) = row_bucket {
            ensure!(
                bucket == self.config.bucket,
                "this file's bytes are in bucket {bucket:?}, not the one this core is configured for"
            );
        }
        self.check_key(key)?;
        Ok(key.to_owned())
    }

    /// Refuses `key` unless it is strictly inside this client's prefix (the module's documentation).
    pub fn check_key(&self, key: &str) -> Result<()> {
        ensure!(!key.is_empty() && key.len() <= MAX_KEY, "an object key must have 1 to {MAX_KEY} bytes");
        ensure!(!key.chars().any(char::is_control), "an object key may not hold control characters");
        ensure!(
            key.split('/').all(|s| !s.is_empty() && s != "." && s != ".."),
            "an object key must be plain segments separated by single slashes"
        );
        let prefix = &self.config.prefix;
        if !prefix.is_empty() {
            ensure!(
                key.strip_prefix(prefix.as_str()).is_some_and(|rest| rest.len() > 1 && rest.starts_with('/')),
                "the object key {key:?} is outside this workspace's prefix"
            );
        }
        Ok(())
    }

    /// The URL of `key` in the bucket (path-style, which R2, MinIO and S3 all take). Its path and query
    /// are already in SigV4's canonical form, which `Url` keeps as they are.
    fn object_url(&self, key: &str, query: &[(&str, &str)]) -> Url {
        let base = self.config.endpoint.path().trim_end_matches('/');
        let mut path = format!("{}/{}", uri_encode(base, false), uri_encode(&self.config.bucket, true));
        if !key.is_empty() {
            path.push('/');
            path.push_str(&uri_encode(key, false));
        }
        let query = canonical_query(query);
        let mut url = self.config.endpoint.clone();
        url.set_path(&path);
        url.set_query((!query.is_empty()).then_some(query.as_str()));
        url
    }

    /// The headers one request to `url` is sent with, signed: Host, the payload's hash, the time,
    /// `extra`, and Authorization.
    pub fn signed_headers(
        &self,
        method: &str,
        url: &Url,
        extra: &[(&str, String)],
        payload_sha256: &str,
        amz_date: &str,
    ) -> Vec<(String, String)> {
        S3SigningKey {
            access_key_id: &self.config.access_key_id,
            secret_access_key: &self.config.secret_access_key,
            region: &self.config.region,
        }
        .signed_headers(method, url, extra, payload_sha256, amz_date)
    }

    fn prepare(
        &self,
        method: &str,
        key: &str,
        query: &[(&str, &str)],
        extra: &[(&str, String)],
        payload_sha256: &str,
    ) -> Result<(Url, Vec<(String, String)>)> {
        // Only a listing addresses the bucket itself, and it names a prefix inside this one's.
        let listing = method == "GET"
            && key.is_empty()
            && query.iter().any(|&(k, v)| matches!((k, v), ("list-type", "2") | ("uploads", "")));
        if !listing {
            self.check_key(key)?;
        }
        let url = self.object_url(key, query);
        let headers = self.signed_headers(method, &url, extra, payload_sha256, &amz_now());
        Ok((url, headers))
    }

    /// One signed request, answered whole. Blocks: call it from a blocking thread, never from async code.
    pub(crate) fn send(
        &self,
        method: &str,
        key: &str,
        query: &[(&str, &str)],
        extra: &[(&str, String)],
        body: Bytes,
    ) -> Result<S3Response> {
        let sha = if body.is_empty() { EMPTY_SHA256.to_owned() } else { hex::encode(Sha256::digest(&body)) };
        let (url, headers) = self.prepare(method, key, query, extra, &sha)?;
        blocking(|| async move {
            let response = exchange(&url, method, &headers, body).await?;
            read_whole(response, MAX_RESPONSE).await
        })
    }

    /// Store `body` as `key`. The bucket checks it against the signed payload hash.
    pub fn put(&self, key: &str, body: Bytes) -> Result<()> {
        let length = body.len().to_string();
        let answer = self.send("PUT", key, &[], &[("content-length", length)], body)?;
        if answer.status / 100 != 2 {
            return Err(answer.error("upload"));
        }
        Ok(())
    }

    /// Upload a file with its already computed payload hash, sending one buffer at a time.
    pub(crate) fn put_file(&self, key: &str, path: &Path, size: u64, sha256: &str) -> Result<()> {
        let (url, headers) = self.prepare("PUT", key, &[], &[("content-length", size.to_string())], sha256)?;
        let file = std::fs::File::open(path)?;
        ensure!(file.metadata()?.len() == size, "the file changed before it was uploaded");
        blocking(|| async move {
            // This runtime serves only this exchange. The file is read when hyper asks for bytes.
            let stream = futures_util::stream::try_unfold((file, size), |(mut file, left)| async move {
                if left == 0 {
                    return Ok::<_, std::io::Error>(None);
                }
                let mut bytes = vec![0; left.min(64 * 1024) as usize];
                file.read_exact(&mut bytes)?;
                let left = left - bytes.len() as u64;
                Ok(Some((Bytes::from(bytes), (file, left))))
            });
            let body = axum::body::Body::from_stream(stream);
            let response = exchange_body(&url, "PUT", &headers, body).await?;
            let answer = read_whole(response, 4096).await?;
            if answer.status / 100 != 2 {
                return Err(answer.error("upload"));
            }
            Ok(())
        })
    }

    /// Start a multipart upload of `key`: its upload id.
    pub(crate) fn start_multipart(&self, key: &str) -> Result<String> {
        self.check_key(key)?;
        let started = self.send("POST", key, &[("uploads", "")], &[], Bytes::new())?;
        if started.status / 100 != 2 {
            return Err(started.error("multipart start"));
        }
        let upload_id = xml_value(&String::from_utf8_lossy(&started.body), "UploadId")
            .context("the object store did not name the multipart upload")?;
        ensure!(
            !upload_id.is_empty() && upload_id.len() <= 1024 && !upload_id.chars().any(char::is_control),
            "the object store named the multipart upload oddly"
        );
        Ok(upload_id)
    }

    /// Abort the multipart upload `upload_id` of `key`, so its parts stop taking space. One the store no
    /// longer knows (completed, or already aborted) counts as aborted.
    pub fn abort_multipart(&self, key: &str, upload_id: &str) -> Result<()> {
        let answer = self.send("DELETE", key, &[("uploadId", upload_id)], &[], Bytes::new())?;
        if answer.status / 100 != 2 && answer.status != 404 {
            return Err(answer.error("multipart abort"));
        }
        Ok(())
    }

    /// Store an object of `size` bytes as `key` in parts, each read by `part(offset, length)`. The upload's
    /// id is handed to `started` as soon as the store names it, so a caller can keep it durably and abort
    /// an upload a crash abandoned (storage.rs `reconcile_uploads`); an error from `started` stops the
    /// upload, which is then aborted.
    pub fn put_multipart(
        &self,
        key: &str,
        size: u64,
        started: impl FnOnce(&str) -> Result<()>,
        mut part: impl FnMut(u64, u64) -> Result<Vec<u8>>,
    ) -> Result<()> {
        let upload_id = self.start_multipart(key)?;
        let sent = (|| {
            started(&upload_id)?;
            let mut tags = Vec::new();
            let mut offset = 0;
            let mut number = 1u32;
            while offset < size {
                let length = (size - offset).min(self.config.part_bytes);
                let bytes = part(offset, length)?;
                ensure!(bytes.len() as u64 == length, "a part of the file changed while it was uploaded");
                let n = number.to_string();
                let length_header = bytes.len().to_string();
                let answer = self.send_retried(
                    "PUT",
                    key,
                    &[("partNumber", &n), ("uploadId", &upload_id)],
                    &[("content-length", length_header)],
                    Bytes::from(bytes),
                )?;
                if answer.status / 100 != 2 {
                    return Err(answer.error("part upload"));
                }
                tags.push((number, answer.header("etag").context("a part upload had no ETag")?.to_owned()));
                offset += length;
                number += 1;
            }
            let mut xml = String::from("<CompleteMultipartUpload>");
            for (n, tag) in tags {
                xml.push_str(&format!("<Part><PartNumber>{n}</PartNumber><ETag>{}</ETag></Part>", xml_escape(&tag)));
            }
            xml.push_str("</CompleteMultipartUpload>");
            self.complete_multipart(key, &upload_id, size, Bytes::from(xml))
        })();
        if sent.is_err() {
            if let Err(e) = self.abort_multipart(key, &upload_id) {
                tracing::warn!("[blobs] could not abort a multipart upload: {e:#}");
            }
        }
        sent
    }

    /// `send`, tried again after each of `PART_RETRY_DELAYS` while the answer is a 5xx or 429 or there
    /// is none. Only for requests that do the same thing however often they arrive (a part's PUT).
    fn send_retried(
        &self,
        method: &str,
        key: &str,
        query: &[(&str, &str)],
        extra: &[(&str, String)],
        body: Bytes,
    ) -> Result<S3Response> {
        let mut delays = PART_RETRY_DELAYS.iter();
        loop {
            let tried = self.send(method, key, query, extra, body.clone());
            let again = match &tried {
                Ok(answer) => transient(answer.status),
                Err(_) => true,
            };
            match delays.next() {
                Some(delay) if again => {
                    match &tried {
                        Ok(answer) => {
                            tracing::warn!("[blobs] the object store answered {}; trying again", answer.status)
                        }
                        Err(e) => tracing::warn!("[blobs] a request to the object store failed; trying again: {e:#}"),
                    }
                    std::thread::sleep(*delay);
                }
                _ => return tried,
            }
        }
    }

    /// Complete the multipart upload `upload_id` of `key`, an object of `size` bytes, with the part list
    /// `xml`. A completion that fails in a way that may pass is sent again. If a later try finds the
    /// store no longer knows the upload, an earlier one may have completed it with its answer lost on
    /// the way: then the object is there, whole, and the upload counts as done.
    fn complete_multipart(&self, key: &str, upload_id: &str, size: u64, xml: Bytes) -> Result<()> {
        let length = xml.len().to_string();
        let send = || {
            self.send(
                "POST",
                key,
                &[("uploadId", upload_id)],
                &[("content-length", length.clone()), ("content-type", "application/xml".into())],
                xml.clone(),
            )
        };
        let mut delays = PART_RETRY_DELAYS.iter();
        let mut retried = false;
        loop {
            let tried = send();
            match &tried {
                Ok(done) if done.status / 100 == 2 => return check_completed(done.status, &done.body),
                Ok(done) if done.status == 404 && retried => {
                    if self.head(key)? == Some(size) {
                        return Ok(());
                    }
                    return Err(done.error("multipart completion"));
                }
                Ok(done) if !transient(done.status) => return Err(done.error("multipart completion")),
                _ => {}
            }
            let Some(delay) = delays.next() else {
                return Err(match tried {
                    Ok(done) => done.error("multipart completion"),
                    Err(e) => e,
                });
            };
            match &tried {
                Ok(done) => tracing::warn!("[blobs] a multipart completion was answered {}; trying again", done.status),
                Err(e) => tracing::warn!("[blobs] a multipart completion failed; trying again: {e:#}"),
            }
            std::thread::sleep(*delay);
            retried = true;
        }
    }

    /// The bytes `start..=end` of `key`, exactly: a short or misplaced answer is an error.
    pub fn get_range(&self, key: &str, start: u64, end: u64) -> Result<Vec<u8>> {
        self.get_range_of(key, start, end, None)
    }

    /// `get_range` of an object this core recorded as `size` bytes, when it knows: an answer for an
    /// object of another size is an error too.
    pub fn get_range_of(&self, key: &str, start: u64, end: u64, size: Option<u64>) -> Result<Vec<u8>> {
        ensure!(start <= end, "an empty range was asked for");
        let want = usize::try_from(end - start + 1)?;
        let answer = self.send("GET", key, &[], &[("range", format!("bytes={start}-{end}"))], Bytes::new())?;
        match answer.status {
            206 => {
                check_content_range(answer.header("content-range"), start, end, Some(answer.body.len()), size)?;
                ensure!(answer.body.len() == want, "a ranged download had {} bytes, not {want}", answer.body.len());
                Ok(answer.body)
            }
            // A server that ignores Range sends the whole object, which must hold the whole range.
            200 => {
                let from = usize::try_from(start)?;
                let to = usize::try_from(end.saturating_add(1))?;
                ensure!(answer.body.len() >= to, "the object is shorter than the range asked for");
                if let Some(size) = size {
                    ensure!(
                        answer.body.len() as u64 == size,
                        "the object store holds {} bytes for an object recorded as {size}: the object changed",
                        answer.body.len()
                    );
                }
                Ok(answer.body[from..to].to_vec())
            }
            404 => Err(krnl_core::AppError::app("not_found", "File removed during download").into()),
            _ => Err(answer.error("download")),
        }
    }

    /// Remove `key`. One already gone counts as removed.
    pub fn delete(&self, key: &str) -> Result<()> {
        let answer = self.send("DELETE", key, &[], &[], Bytes::new())?;
        if answer.status / 100 != 2 && answer.status != 404 {
            return Err(answer.error("delete"));
        }
        Ok(())
    }

    /// The size of `key`, or None when there is no such object.
    pub fn head(&self, key: &str) -> Result<Option<u64>> {
        let answer = self.send("HEAD", key, &[], &[], Bytes::new())?;
        match answer.status {
            200 => Ok(Some(
                answer.header("content-length").and_then(|v| v.trim().parse().ok()).context("HEAD had no length")?,
            )),
            404 => Ok(None),
            _ => Err(answer.error("inspection")),
        }
    }

    /// Every object whose key starts with `under`, which must lie inside this client's prefix. Pages
    /// through ListObjectsV2 to the end.
    pub fn list(&self, under: &str) -> Result<Vec<Listed>> {
        // `under` ends in a slash; the key check takes it without.
        if !under.is_empty() || !self.config.prefix.is_empty() {
            self.check_key(under.trim_end_matches('/'))?;
        }
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        let mut tokens = std::collections::HashSet::new();
        for _ in 0..10_000 {
            let mut query = vec![("list-type", "2"), ("prefix", under)];
            if let Some(t) = token.as_deref() {
                query.push(("continuation-token", t));
            }
            let answer = self.send("GET", "", &query, &[], Bytes::new())?;
            if answer.status != 200 {
                return Err(answer.error("listing"));
            }
            let text = String::from_utf8_lossy(&answer.body).into_owned();
            let text = listing_xml(&text)?;
            ensure!(text.contains("<ListBucketResult"), "the object store's listing is not a ListBucketResult");
            for block in xml_blocks(&text, "Contents") {
                let key = xml_value(block, "Key").context("a listed object had no key")?;
                let size = xml_value(block, "Size").and_then(|s| s.trim().parse().ok()).unwrap_or(0);
                let last_modified = xml_value(block, "LastModified").and_then(|s| s.trim().parse().ok());
                ensure!(key.starts_with(under), "the listing named {key:?}, outside {under:?}");
                out.push(Listed { key, size, last_modified });
            }
            if xml_value(&text, "IsTruncated").as_deref() != Some("true") {
                return Ok(out);
            }
            let next = xml_value(&text, "NextContinuationToken").context("a truncated listing had no token")?;
            // A store that hands back a token it gave before would send the same pages round and round,
            // each one's objects listed again, until the page limit.
            ensure!(
                !next.is_empty() && tokens.insert(next.clone()),
                "the object store's listing went back to a page it had already sent"
            );
            token = Some(next);
        }
        bail!("the object store's listing did not end")
    }

    /// Empty a dedicated bucket, or clear a single prefix and its pending multipart uploads.
    pub fn clear(&self, under: &str) -> Result<()> {
        if !under.is_empty() || !self.config.prefix.is_empty() {
            self.check_key(under.trim_end_matches('/'))?;
        }
        // Re-list after each page. Aborting uploads first prevents an in-progress
        // upload from recreating an object after the object inventory is taken. An abort the store
        // answers 404 counts as done, so a store that keeps listing an upload it was told to abort would
        // send this round for ever. A listing that lags may show one again, so each upload is aborted
        // up to three times; a page with nothing left to abort ends the clear with an error, and the
        // rounds are bounded.
        let mut aborted: HashMap<(String, String), u32> = HashMap::new();
        for round in 0.. {
            ensure!(round < 10_000, "the object store's multipart uploads did not run out");
            let answer = self.send("GET", "", &[("uploads", ""), ("prefix", under)], &[], Bytes::new())?;
            ensure!(answer.status == 200, "multipart listing failed: HTTP {}", answer.status);
            let xml = std::str::from_utf8(&answer.body)?;
            let xml = listing_xml(xml)?;
            ensure!(xml.contains("<ListMultipartUploadsResult"), "invalid multipart listing");
            let mut found = false;
            let mut new = false;
            for upload in xml_blocks(&xml, "Upload") {
                let key = xml_value(upload, "Key").context("multipart listing did not name a key")?;
                let id = xml_value(upload, "UploadId").context("multipart listing did not name an upload")?;
                ensure!(key.starts_with(under), "multipart listing returned a key outside its prefix");
                self.check_key(&key)?;
                found = true;
                let tries = aborted.entry((key.clone(), id.clone())).or_default();
                if *tries < 3 {
                    *tries += 1;
                    self.abort_multipart(&key, &id)?;
                    new = true;
                }
            }
            if !found {
                ensure!(xml_value(&xml, "IsTruncated").as_deref() != Some("true"), "empty truncated listing");
                break;
            }
            ensure!(new, "the object store still lists multipart uploads it was told to abort");
        }
        for object in self.list(under)? {
            self.check_key(&object.key)?;
            self.delete(&object.key)?;
        }
        ensure!(self.list(under)?.is_empty(), "objects remain after deletion");
        Ok(())
    }

    /// The bytes `start..=end` of `key`, an object this core recorded as `size` bytes, as a body that
    /// streams them as they arrive, for a download. An answer for an object of another size is refused;
    /// a body that stalls for `IDLE`, takes longer than `download_timeout` in all, or ends short ends the
    /// download with an error. Runs on the caller's runtime.
    pub async fn stream_range(&self, key: &str, start: u64, end: u64, size: u64) -> Result<axum::body::Body> {
        let (body, _) = self.stream_range_response(key, start, end, size, false).await?;
        Ok(body)
    }

    /// Stream a complete export with a size-scaled transfer deadline.
    pub async fn stream_object(&self, key: &str, size: u64) -> Result<axum::body::Body> {
        ensure!(size > 0, "empty export object");
        let (body, _) = self.stream_range_response(key, 0, size - 1, size, true).await?;
        Ok(body)
    }

    /// Backup transfer starting at `start`. A store may send the full object on the first request.
    pub(crate) async fn stream_backup_range(
        &self,
        key: &str,
        start: u64,
        end: u64,
        size: u64,
    ) -> Result<(axum::body::Body, u64)> {
        self.stream_range_response(key, start, end, size, true).await
    }

    async fn stream_range_response(
        &self,
        key: &str,
        start: u64,
        end: u64,
        size: u64,
        accept_full: bool,
    ) -> Result<(axum::body::Body, u64)> {
        let (url, headers) =
            self.prepare("GET", key, &[], &[("range", format!("bytes={start}-{end}"))], EMPTY_SHA256)?;
        let started = tokio::time::Instant::now();
        let response = tokio::time::timeout(TIMEOUT, exchange(&url, "GET", &headers, Bytes::new()))
            .await
            .map_err(|_| anyhow::anyhow!("the object store did not answer in time"))??;
        match response.status().as_u16() {
            206 => {
                let range = response.headers().get("content-range").and_then(|v| v.to_str().ok());
                check_content_range(range, start, end, None, Some(size))?;
                let expected = end - start + 1;
                let remaining = if accept_full && expected == size {
                    backup_range_timeout(start, size).saturating_sub(started.elapsed())
                } else if accept_full {
                    TIMEOUT.saturating_sub(started.elapsed())
                } else {
                    download_timeout(expected).saturating_sub(started.elapsed())
                };
                Ok((timed_body(response.into_body(), expected, IDLE, remaining), expected))
            }
            200 if accept_full && start == 0 => {
                let remaining = backup_range_timeout(start, size).saturating_sub(started.elapsed());
                Ok((timed_body(response.into_body(), size, IDLE, remaining), size))
            }
            404 => Err(krnl_core::AppError::app("not_found", "File removed during download").into()),
            _ => Err(read_whole(response, 4096).await?.error("download")),
        }
    }
}

/// The initial backup GET may return the entire object. Allow one second per MiB on top of the
/// usual response budget, up to one day, while still requiring regular progress.
pub(crate) fn backup_range_timeout(start: u64, size: u64) -> Duration {
    if start == 0 {
        download_timeout(size)
    } else {
        TIMEOUT
    }
}

/// How long a download of `bytes` may take in all: the usual response budget and a second per MiB, up
/// to a day, while `IDLE` still requires regular progress. A flat `TIMEOUT` cut off every download of
/// an offloaded file that took more than two minutes, after its headers had said the whole length.
pub(crate) fn download_timeout(bytes: u64) -> Duration {
    (TIMEOUT + Duration::from_secs(bytes.div_ceil(FULL_TRANSFER_BYTES_PER_SECOND))).min(FULL_TRANSFER_CAP)
}

/// `incoming` as a body that fails when no bytes arrive for `idle`, when the whole of it takes longer
/// than `overall`, or when it ends having sent other than `expected` bytes.
pub(crate) fn timed_body<B>(incoming: B, expected: u64, idle: Duration, overall: Duration) -> axum::body::Body
where
    B: hyper::body::Body<Data = Bytes> + Send + Unpin + 'static,
    B::Error: std::error::Error + Send + Sync + 'static,
{
    use std::io::{Error, ErrorKind};
    let started = tokio::time::Instant::now();
    let deadline = started + overall;
    let stream = futures_util::stream::unfold(
        (incoming, 0u64, false, started + idle),
        move |(mut body, seen, done, progress)| async move {
            if done {
                return None;
            }
            let next = tokio::time::timeout_at(deadline.min(progress), body.frame()).await;
            match next {
                Err(_) => Some((
                    Err(Error::new(ErrorKind::TimedOut, "the object store stopped sending the file")),
                    (body, seen, true, progress),
                )),
                Ok(None) if seen == expected => None,
                Ok(None) => Some((
                    Err(Error::new(ErrorKind::UnexpectedEof, "the object store sent less than the file")),
                    (body, seen, true, progress),
                )),
                Ok(Some(Err(e))) => Some((Err(Error::other(e)), (body, seen, true, progress))),
                Ok(Some(Ok(frame))) => {
                    let data = frame.into_data().unwrap_or_default();
                    let seen = seen + data.len() as u64;
                    if seen > expected {
                        return Some((
                            Err(Error::new(ErrorKind::InvalidData, "the object store sent more than the file")),
                            (body, seen, true, progress),
                        ));
                    }
                    let progress = if data.is_empty() { progress } else { tokio::time::Instant::now() + idle };
                    Some((Ok(data), (body, seen, false, progress)))
                }
            }
        },
    );
    axum::body::Body::from_stream(stream)
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// Now, as SigV4 writes it: `20130524T000000Z`.
pub fn amz_now() -> String {
    jiff::Timestamp::now().strftime("%Y%m%dT%H%M%SZ").to_string()
}

/// RFC 3986 encoding as SigV4 wants it: only unreserved characters kept, upper-case hex, and `/` kept
/// unless `slash` says to encode it.
pub fn uri_encode(value: &str, slash: bool) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') || (b == b'/' && !slash) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The query string, sorted by name and encoded, as both the URL and the signature carry it.
pub fn canonical_query(query: &[(&str, &str)]) -> String {
    let mut pairs: Vec<(String, String)> =
        query.iter().map(|(k, v)| (uri_encode(k, true), uri_encode(v, true))).collect();
    pairs.sort();
    pairs.into_iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

/// SigV4's canonical request. `headers` are lower-case and sorted.
pub fn canonical_request(
    method: &str,
    uri: &str,
    query: &str,
    headers: &[(String, String)],
    payload_sha256: &str,
) -> String {
    let lines: String = headers.iter().map(|(n, v)| format!("{n}:{v}\n")).collect();
    let names = headers.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(";");
    format!("{method}\n{uri}\n{query}\n{lines}\n{names}\n{payload_sha256}")
}

pub fn string_to_sign(amz_date: &str, scope: &str, canonical_request: &str) -> String {
    format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}", hex::encode(Sha256::digest(canonical_request.as_bytes())))
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts a key of any length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// The signature of `string_to_sign` with the key SigV4 derives from the secret for `date` (YYYYMMDD).
pub fn signature(secret: &str, date: &str, region: &str, service: &str, string_to_sign: &str) -> String {
    let prefixed = Zeroizing::new(format!("AWS4{secret}"));
    let key = Zeroizing::new(hmac(prefixed.as_bytes(), date));
    let key = Zeroizing::new(hmac(&key, region));
    let key = Zeroizing::new(hmac(&key, service));
    let key = Zeroizing::new(hmac(&key, "aws4_request"));
    hex::encode(hmac(&key, string_to_sign))
}

// ----- The wire -----

static TLS: LazyLock<TlsConnector> = LazyLock::new(|| {
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("ring offers TLS 1.2 and 1.3")
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    TlsConnector::from(Arc::new(config))
});

/// Runs `work` to the end on a runtime of its own, on a thread of its own, so it can be called from any
/// thread: a store closure, an action's thread, or (blocking it) an async task.
pub(crate) fn blocking<T, F, Fut>(work: F) -> Result<T>
where
    T: Send,
    F: FnOnce() -> Fut + Send,
    Fut: Future<Output = Result<T>>,
{
    blocking_with_timeout(TIMEOUT, work)
}

pub(crate) fn blocking_with_timeout<T, F, Fut>(timeout: Duration, work: F) -> Result<T>
where
    T: Send,
    F: FnOnce() -> Fut + Send,
    Fut: Future<Output = Result<T>>,
{
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
                let out = runtime.block_on(async {
                    tokio::time::timeout(timeout, work())
                        .await
                        .unwrap_or_else(|_| Err(anyhow::anyhow!("the remote service did not answer in time")))
                });
                runtime.shutdown_background();
                out
            })
            .join()
            .unwrap_or_else(|_| Err(anyhow::anyhow!("a request to a remote service panicked")))
    })
}

/// Sends one request to `url`, over TLS for https, and gives back the response headers.
pub(crate) async fn exchange(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Bytes,
) -> Result<hyper::Response<Incoming>> {
    exchange_body(url, method, headers, Full::new(body)).await
}

pub(crate) async fn exchange_body<B>(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: B,
) -> Result<hyper::Response<Incoming>>
where
    B: hyper::body::Body<Data = Bytes> + Send + 'static,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let host = url.host_str().context("no host in URL")?.trim_start_matches('[').trim_end_matches(']').to_owned();
    let port = url.port_or_known_default().context("no port for URL")?;
    let tcp =
        TcpStream::connect((host.as_str(), port)).await.with_context(|| format!("connecting to {host}:{port}"))?;
    tcp.set_nodelay(true).ok();
    let target = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_owned(),
    };
    let mut builder = hyper::Request::builder().method(method).uri(target);
    let mut has_host = false;
    for (name, value) in headers {
        has_host |= name.eq_ignore_ascii_case("host");
        builder = builder.header(name.as_str(), value.as_str());
    }
    if !has_host {
        let authority = match url.port() {
            Some(port) => format!("{}:{port}", url.host_str().unwrap_or_default()),
            None => url.host_str().unwrap_or_default().to_owned(),
        };
        builder = builder.header("host", authority);
    }
    if !headers.iter().any(|(n, _)| n.eq_ignore_ascii_case("content-length")) {
        if let Some(size) = body.size_hint().exact().filter(|&size| size != 0) {
            builder = builder.header("content-length", size);
        }
    }
    let request = builder.body(body)?;
    match url.scheme() {
        "https" => {
            let name = ServerName::try_from(host.trim_end_matches('.').to_owned())?;
            let stream = TLS.connect(name, tcp).await?;
            let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
            tokio::spawn(connection);
            Ok(sender.send_request(request).await?)
        }
        "http" => {
            let (mut sender, connection) = http1::handshake(TokioIo::new(tcp)).await?;
            tokio::spawn(connection);
            Ok(sender.send_request(request).await?)
        }
        other => bail!("cannot send to a {other}: URL"),
    }
}

pub(crate) async fn read_whole(response: hyper::Response<Incoming>, limit: usize) -> Result<S3Response> {
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .map(|(n, v)| (n.as_str().to_owned(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
        .collect();
    let mut body = Vec::new();
    let mut incoming = response.into_body();
    loop {
        let frame = tokio::time::timeout(IDLE, incoming.frame())
            .await
            .map_err(|_| anyhow::anyhow!("the remote service stopped sending its answer"))?;
        let Some(frame) = frame else { break };
        let Ok(data) = frame?.into_data() else { continue };
        ensure!(body.len() + data.len() <= limit, "the response was too large");
        body.extend_from_slice(&data);
    }
    Ok(S3Response { status, headers, body })
}

#[cfg(test)]
pub(crate) mod tests;
