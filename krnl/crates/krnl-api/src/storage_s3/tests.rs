//! The object store adapter against AWS's published SigV4 example and a mock S3 server that checks every
//! request's signature itself, and stored files offloaded to it end to end: upload, ranged download through
//! `/api/storage`, copies that share an object, and deletes that reach the bucket only after their write
//! commits. Nothing leaves this machine.

use krnl_store::test_support::test_dir;
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use krnl_core::Table;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::*;
use crate::functions::world::World;
use crate::storage::{self, OffloadState, Offloaded, UploadRecord};
use crate::App;

/// Serves `router` on 127.0.0.1 from a runtime on a thread of its own, so a test may block on it (the
/// store's blocking client) from its own runtime.
pub(crate) fn spawn_on_own_thread(router: Router) -> SocketAddr {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            tx.send(listener.local_addr().unwrap()).unwrap();
            axum::serve(listener, router).await.unwrap();
        });
    });
    rx.recv().unwrap()
}

// TS: none. AWS's own example, "Example: GET Object" in "Signature Calculations for the Authorization
// Header: Transferring Payload in a Single Chunk (AWS Signature Version 4)".
#[test]
fn a_legacy_row_is_read_only_once_the_operator_binds_legacy_rows_to_the_bucket() {
    let config = |legacy: Option<&str>| S3Config {
        endpoint: Url::parse("https://r2.example").unwrap(),
        bucket: "krnl-blobs".into(),
        prefix: "ws".into(),
        access_key_id: "AKID".into(),
        secret_access_key: "secret".into(),
        region: "auto".into(),
        multipart_threshold: MULTIPART_THRESHOLD,
        part_bytes: PART_BYTES,
        legacy_bucket: legacy.map(str::to_owned),
    };
    let unbound = S3Client::new(config(None));
    for bucket in [None, Some("krnl-blobs")] {
        let err = unbound.legacy_object(bucket, "ws/file").unwrap_err().to_string();
        assert!(err.contains("KRNL_S3_LEGACY_BUCKET"), "{bucket:?}: {err}");
    }
    let bound = S3Client::new(config(Some("krnl-blobs")));
    assert_eq!(bound.legacy_object(None, "ws/file").unwrap(), "ws/file");
    assert_eq!(bound.legacy_object(Some("krnl-blobs"), "ws/file").unwrap(), "ws/file");
    assert!(bound.legacy_object(Some("someone-elses"), "ws/file").is_err());
    assert!(bound.legacy_object(None, "other/file").is_err());
}

#[test]
fn signatures_match_the_aws_documentation_example() {
    let headers: Vec<(String, String)> = vec![
        ("host".into(), "examplebucket.s3.amazonaws.com".into()),
        ("range".into(), "bytes=0-9".into()),
        ("x-amz-content-sha256".into(), EMPTY_SHA256.into()),
        ("x-amz-date".into(), "20130524T000000Z".into()),
    ];
    let canonical = canonical_request("GET", "/test.txt", "", &headers, EMPTY_SHA256);
    let to_sign = string_to_sign("20130524T000000Z", "20130524/us-east-1/s3/aws4_request", &canonical);
    assert_eq!(to_sign.lines().last().unwrap(), "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972");
    assert_eq!(
        signature("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "20130524", "us-east-1", "s3", &to_sign),
        "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    );
}

#[test]
fn keys_and_queries_are_encoded_as_sigv4_wants() {
    assert_eq!(uri_encode("krnl/ws 1/a+b~c", false), "krnl/ws%201/a%2Bb~c");
    assert_eq!(uri_encode("a/b", true), "a%2Fb");
    assert_eq!(canonical_query(&[("uploadId", "x y"), ("partNumber", "2")]), "partNumber=2&uploadId=x%20y");
    assert_eq!(canonical_query(&[("uploads", "")]), "uploads=");
}

fn env(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let vars: HashMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    move |name| vars.get(name).cloned()
}

#[test]
fn the_object_store_is_configured_only_by_its_settings() {
    assert!(S3Config::from_env(env(&[])).unwrap().is_none());
    assert!(S3Config::from_env(env(&[("KRNL_BLOB_BACKEND", "sqlite")])).unwrap().is_none());
    assert!(S3Config::from_env(env(&[("KRNL_BLOB_BACKEND", "dropbox")])).is_err());
    let missing = S3Config::from_env(env(&[("KRNL_BLOB_BACKEND", "s3"), ("KRNL_S3_ENDPOINT", "https://r2.example")]));
    assert!(missing.unwrap_err().to_string().contains("KRNL_S3_BUCKET"));
    let config = S3Config::from_env(env(&[
        ("KRNL_BLOB_BACKEND", "s3"),
        ("KRNL_S3_ENDPOINT", "https://acct.r2.cloudflarestorage.com"),
        ("KRNL_S3_BUCKET", "krnl-blobs"),
        ("KRNL_S3_PREFIX", "/workspaces/one/"),
        ("KRNL_S3_ACCESS_KEY_ID", "AKID"),
        ("KRNL_S3_SECRET_ACCESS_KEY", "very-secret"),
    ]))
    .unwrap()
    .unwrap();
    assert_eq!(
        (config.bucket.as_str(), config.prefix.as_str(), config.region.as_str()),
        ("krnl-blobs", "workspaces/one", "auto")
    );
    let client = S3Client::new(config.clone());
    assert_eq!(client.object_key("kg2abc"), "workspaces/one/kg2abc");
    // R2 as it wants to be asked: path style on the account's endpoint, signed for region `auto`, with
    // the payload's own hash and none of the checksum headers it does not take.
    let url = client.object_url("workspaces/one/backups/a b", &[]);
    assert_eq!(url.as_str(), "https://acct.r2.cloudflarestorage.com/krnl-blobs/workspaces/one/backups/a%20b");
    let listing = client.object_url("", &[("list-type", "2"), ("prefix", "workspaces/one/backups/")]);
    assert_eq!(
        listing.as_str(),
        "https://acct.r2.cloudflarestorage.com/krnl-blobs?list-type=2&prefix=workspaces%2Fone%2Fbackups%2F"
    );
    let headers = client.signed_headers("GET", &url, &[], EMPTY_SHA256, "20261125T120000Z");
    let auth = &headers.iter().find(|(n, _)| n == "authorization").unwrap().1;
    assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=AKID/20261125/auto/s3/aws4_request"), "{auth}");
    assert!(auth.contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date,"), "{auth}");
    assert!(headers.iter().any(|(n, v)| n == "host" && v == "acct.r2.cloudflarestorage.com"));
    assert!(!headers.iter().any(|(n, _)| n.starts_with("x-amz-checksum") || n.starts_with("x-amz-sdk")));
    // The secret never reaches a log line.
    assert!(!format!("{config:?}").contains("very-secret"));
}

// ----- A mock S3 -----

const ACCESS: &str = "AKIAMOCK";
const SECRET: &str = "mock/secret/key";

#[derive(Default)]
pub(crate) struct Mock {
    pub objects: HashMap<String, Vec<u8>>,
    uploads: HashMap<String, BTreeMap<u32, Vec<u8>>>,
    /// "METHOD path?query" of every request, signed or not.
    log: Vec<String>,
    bad_signatures: usize,
    /// Answer the next this many requests with a 503, as a store that is down does.
    pub fail_next: usize,
    /// Answer the next this many multipart part uploads with a 503, everything else as usual.
    pub fail_parts: usize,
    /// Complete the next multipart upload, then answer the completion with a 500, as when the answer
    /// is lost on its way back.
    pub lose_completion: bool,
    /// Multipart uploads (key, id) that the next this many multipart listings name, whether or not
    /// they were aborted, as a store whose listing never catches up does.
    pub ghost_uploads: (Vec<(String, String)>, usize),
    /// Answer every listing page after the first with the token it was asked for.
    pub repeat_token: bool,
    /// Object keys whose deletes are answered with a 503.
    pub fail_deletes_of: Vec<String>,
    /// Answer multipart completions 200 with an error document in the body.
    pub complete_with_error: bool,
    /// Change a byte of the completed object while preserving its length.
    pub corrupt_completion: bool,
    /// Answer ranged reads with a Content-Range for other bytes than were asked for.
    pub wrong_range: bool,
    pub ignore_range: bool,
    before_get: Option<Box<dyn FnOnce() + Send>>,
    pub before_head: Option<Box<dyn FnOnce() + Send>>,
    pub fail_head_once: Option<String>,
    /// Answer no HEAD of a stored file before this many of them wait for an answer.
    pub heads_together: Option<Arc<Together>>,
    /// An object key whose reads are answered with a 503.
    pub fail_gets_of: Option<String>,
    /// Answer ranged reads with this many bytes fewer than asked, the range claimed in full.
    pub short_by: usize,
    /// Answer multipart aborts with a 503, everything else as usual.
    pub fail_aborts: bool,
    /// Refuse every object delete with a 403, as a bucket whose key may not delete does.
    pub refuse_deletes: bool,
}

/// Far longer than any step here takes. It only makes a test that would hang fail.
pub(crate) const NEVER: Duration = Duration::from_secs(30);

pub(crate) struct Together {
    all_here: tokio::sync::Barrier,
    waiting: AtomicUsize,
    /// The most that ever waited at once.
    pub most: AtomicUsize,
}

impl Together {
    pub(crate) fn new(count: usize) -> Arc<Self> {
        Arc::new(Self { all_here: tokio::sync::Barrier::new(count), waiting: 0.into(), most: 0.into() })
    }

    async fn wait(&self) {
        let waiting = self.waiting.fetch_add(1, Ordering::SeqCst) + 1;
        self.most.fetch_max(waiting, Ordering::SeqCst);
        tokio::time::timeout(NEVER, self.all_here.wait()).await.expect("too few HEADs were sent at once");
        self.waiting.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) struct MockS3 {
    pub addr: SocketAddr,
    pub bucket: String,
    pub state: Arc<Mutex<Mock>>,
}

impl MockS3 {
    pub(crate) fn object(&self, key: &str) -> Option<Vec<u8>> {
        self.state.lock().unwrap().objects.get(key).cloned()
    }
    pub(crate) fn log(&self) -> Vec<String> {
        self.state.lock().unwrap().log.clone()
    }
    pub(crate) fn keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self.state.lock().unwrap().objects.keys().cloned().collect();
        keys.sort();
        keys
    }
    pub(crate) fn config(&self, prefix: &str) -> S3Config {
        S3Config {
            endpoint: Url::parse(&format!("http://{}", self.addr)).unwrap(),
            bucket: self.bucket.clone(),
            prefix: prefix.into(),
            access_key_id: ACCESS.into(),
            secret_access_key: SECRET.into(),
            region: "auto".into(),
            multipart_threshold: MULTIPART_THRESHOLD,
            part_bytes: PART_BYTES,
            legacy_bucket: None,
        }
    }
}

static BUCKETS: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn mock_s3() -> MockS3 {
    let bucket = format!("mock-bucket-{}", BUCKETS.fetch_add(1, Ordering::SeqCst));
    let state = Arc::new(Mutex::new(Mock::default()));
    let router = Router::new().fallback(answer).with_state((bucket.clone(), state.clone()));
    MockS3 { addr: spawn_on_own_thread(router), bucket, state }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            out.push(u8::from_str_radix(&s[i + 1..i + 3], 16).unwrap());
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap()
}

fn s3_error(status: StatusCode, code: &str) -> Response {
    (status, format!("<?xml version=\"1.0\"?><Error><Code>{code}</Code></Error>")).into_response()
}

/// The request's signature, worked out here from what arrived on the wire, against the one it carries.
fn signature_ok(method: &str, req: &axum::http::request::Parts, body: &[u8]) -> bool {
    let header = |n: &str| req.headers.get(n).and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
    let auth = header("authorization");
    let Some(rest) = auth.strip_prefix("AWS4-HMAC-SHA256 ") else { return false };
    let field =
        |name: &str| rest.split(", ").find_map(|p| p.strip_prefix(&format!("{name}="))).unwrap_or_default().to_owned();
    let credential = field("Credential");
    let mut scope = credential.splitn(2, '/');
    let (Some(access), Some(scope)) = (scope.next(), scope.next()) else { return false };
    let signed = field("SignedHeaders");
    let names: Vec<&str> = signed.split(';').collect();
    if access != ACCESS || !["host", "x-amz-content-sha256", "x-amz-date"].iter().all(|n| names.contains(n)) {
        return false;
    }
    // The payload is the one that was signed.
    let payload = header("x-amz-content-sha256");
    if payload != hex::encode(Sha256::digest(body)) {
        return false;
    }
    let amz_date = header("x-amz-date");
    let date = &amz_date[..8.min(amz_date.len())];
    if scope != format!("{date}/auto/s3/aws4_request") {
        return false;
    }
    let mut pairs: Vec<&str> = req.uri.query().unwrap_or_default().split('&').filter(|p| !p.is_empty()).collect();
    pairs.sort();
    let query = pairs
        .iter()
        .map(|p| if p.contains('=') { p.to_string() } else { format!("{p}=") })
        .collect::<Vec<_>>()
        .join("&");
    let headers: Vec<(String, String)> = names.iter().map(|n| (n.to_string(), header(n).trim().to_owned())).collect();
    let canonical = canonical_request(method, req.uri.path(), &query, &headers, &payload);
    let to_sign = string_to_sign(&amz_date, scope, &canonical);
    signature(SECRET, date, "auto", "s3", &to_sign) == field("Signature")
}

async fn answer(State((bucket, state)): State<(String, Arc<Mutex<Mock>>)>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap().to_vec();
    let method = parts.method.as_str().to_owned();
    let query = parts.uri.query().unwrap_or_default().to_owned();
    if method == "HEAD" && !parts.uri.path().contains("/backups/") {
        let together = state.lock().unwrap().heads_together.clone();
        if let Some(together) = together {
            together.wait().await;
        }
    }
    let mut mock = state.lock().unwrap();
    mock.log.push(format!(
        "{method} {}{}",
        parts.uri.path(),
        if query.is_empty() { String::new() } else { format!("?{query}") }
    ));
    if !signature_ok(&method, &parts, &body) {
        mock.bad_signatures += 1;
        return s3_error(StatusCode::FORBIDDEN, "SignatureDoesNotMatch");
    }
    if mock.fail_next > 0 {
        mock.fail_next -= 1;
        return s3_error(StatusCode::SERVICE_UNAVAILABLE, "SlowDown");
    }
    let param = |name: &str| query.split('&').find_map(|p| p.strip_prefix(&format!("{name}="))).map(percent_decode);
    if parts.uri.path() == format!("/{bucket}")
        && method == "GET"
        && query.split('&').any(|p| p == "uploads=" || p == "uploads")
    {
        let mut xml = String::from("<?xml version=\"1.0\"?><ListMultipartUploadsResult>");
        if mock.ghost_uploads.1 > 0 {
            mock.ghost_uploads.1 -= 1;
            for (key, id) in &mock.ghost_uploads.0 {
                xml.push_str(&format!("<Upload><Key>{}</Key><UploadId>{id}</UploadId></Upload>", xml_escape(key)));
            }
        }
        xml.push_str("<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>");
        return (StatusCode::OK, xml).into_response();
    }
    if parts.uri.path() == format!("/{bucket}") && method == "GET" && param("list-type").as_deref() == Some("2") {
        let prefix = param("prefix").unwrap_or_default();
        let mut keys: Vec<(&String, &Vec<u8>)> = mock.objects.iter().filter(|(k, _)| k.starts_with(&prefix)).collect();
        keys.sort();
        // Two to a page, so a listing has to follow its continuation tokens.
        let after = param("continuation-token");
        let start = after.as_deref().map_or(0, |t| keys.iter().position(|(k, _)| k.as_str() > t).unwrap_or(keys.len()));
        let page: Vec<_> = keys.iter().skip(start).take(2).collect();
        let more = start + page.len() < keys.len();
        let mut xml = String::from("<?xml version=\"1.0\"?><ListBucketResult>");
        for (k, v) in &page {
            xml.push_str(&format!("<Contents><Key>{}</Key><Size>{}</Size></Contents>", xml_escape(k), v.len()));
        }
        xml.push_str(&format!("<IsTruncated>{more}</IsTruncated>"));
        if more {
            let token = match after.as_deref() {
                Some(asked) if mock.repeat_token => asked.to_owned(),
                _ => page.last().unwrap().0.clone(),
            };
            xml.push_str(&format!("<NextContinuationToken>{}</NextContinuationToken>", xml_escape(&token)));
        }
        xml.push_str("</ListBucketResult>");
        return (StatusCode::OK, xml).into_response();
    }
    let Some(key) = parts.uri.path().strip_prefix(&format!("/{bucket}/")) else {
        return s3_error(StatusCode::NOT_FOUND, "NoSuchBucket");
    };
    let key = percent_decode(key);
    if method == "DELETE" && param("uploadId").is_none() && mock.fail_deletes_of.contains(&key) {
        return s3_error(StatusCode::SERVICE_UNAVAILABLE, "SlowDown");
    }
    match (
        method.as_str(),
        param("uploadId"),
        param("partNumber"),
        query.split('&').any(|p| p == "uploads=" || p == "uploads"),
    ) {
        ("POST", None, None, true) => {
            let id = format!("upload-{}", mock.uploads.len() + 1);
            mock.uploads.insert(id.clone(), BTreeMap::new());
            (
                StatusCode::OK,
                format!("<InitiateMultipartUploadResult><UploadId>{id}</UploadId></InitiateMultipartUploadResult>"),
            )
                .into_response()
        }
        ("PUT", Some(id), Some(n), _) => {
            if mock.fail_parts > 0 {
                mock.fail_parts -= 1;
                return s3_error(StatusCode::SERVICE_UNAVAILABLE, "SlowDown");
            }
            let Some(parts) = mock.uploads.get_mut(&id) else { return s3_error(StatusCode::NOT_FOUND, "NoSuchUpload") };
            let n: u32 = n.parse().unwrap();
            parts.insert(n, body);
            (StatusCode::OK, [(header::ETAG, format!("\"etag-{n}\""))]).into_response()
        }
        ("POST", Some(id), None, _) => {
            let Some(parts) = mock.uploads.remove(&id) else { return s3_error(StatusCode::NOT_FOUND, "NoSuchUpload") };
            let xml = String::from_utf8(body).unwrap();
            for n in parts.keys() {
                assert!(
                    xml.contains(&format!("<PartNumber>{n}</PartNumber><ETag>&quot;etag-{n}&quot;</ETag>")),
                    "{xml}"
                );
            }
            if mock.complete_with_error {
                return (StatusCode::OK, "<?xml version=\"1.0\"?><Error><Code>InternalError</Code></Error>")
                    .into_response();
            }
            let mut whole: Vec<u8> = parts.into_values().flatten().collect();
            if mock.corrupt_completion {
                *whole.first_mut().unwrap() ^= 1;
            }
            mock.objects.insert(key, whole);
            if std::mem::take(&mut mock.lose_completion) {
                return s3_error(StatusCode::INTERNAL_SERVER_ERROR, "InternalError");
            }
            (
                StatusCode::OK,
                "<CompleteMultipartUploadResult><Key>k</Key><ETag>&quot;whole-etag&quot;</ETag></CompleteMultipartUploadResult>",
            )
                .into_response()
        }
        ("DELETE", Some(id), None, _) => {
            if mock.fail_aborts {
                return s3_error(StatusCode::SERVICE_UNAVAILABLE, "SlowDown");
            }
            mock.uploads.remove(&id);
            StatusCode::NO_CONTENT.into_response()
        }
        ("PUT", None, None, false) => {
            mock.objects.insert(key, body);
            StatusCode::OK.into_response()
        }
        ("GET", None, None, false) => {
            if let Some(before) = mock.before_get.take() {
                before();
            }
            if mock.fail_gets_of.as_ref() == Some(&key) {
                return s3_error(StatusCode::SERVICE_UNAVAILABLE, "SlowDown");
            }
            let Some(object) = mock.objects.get(&key) else { return s3_error(StatusCode::NOT_FOUND, "NoSuchKey") };
            if mock.ignore_range {
                return (StatusCode::OK, object.clone()).into_response();
            }
            let range =
                parts.headers.get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(|r| r.strip_prefix("bytes="));
            let Some((start, end)) = range.and_then(|r| r.split_once('-')) else {
                return (StatusCode::OK, object.clone()).into_response();
            };
            let start: usize = start.parse().unwrap();
            let end: usize = end.parse::<usize>().unwrap().min(object.len() - 1);
            let claimed = if mock.wrong_range {
                format!("bytes {}-{}/{}", start + 1, end, object.len())
            } else {
                format!("bytes {start}-{end}/{}", object.len())
            };
            let mut body = object[start..=end].to_vec();
            body.truncate(body.len().saturating_sub(mock.short_by));
            (StatusCode::PARTIAL_CONTENT, [(header::CONTENT_RANGE, claimed)], body).into_response()
        }
        ("HEAD", None, None, false) => {
            if let Some(before) = mock.before_head.take() {
                before();
            }
            if mock.fail_head_once.as_deref() == Some(key.as_str()) {
                mock.fail_head_once = None;
                return s3_error(StatusCode::SERVICE_UNAVAILABLE, "SlowDown");
            }
            match mock.objects.get(&key) {
                Some(object) => (StatusCode::OK, [(header::CONTENT_LENGTH, object.len().to_string())]).into_response(),
                None => StatusCode::NOT_FOUND.into_response(),
            }
        }
        ("DELETE", None, None, false) => {
            if mock.refuse_deletes {
                return s3_error(StatusCode::FORBIDDEN, "AccessDenied");
            }
            mock.objects.remove(&key);
            StatusCode::NO_CONTENT.into_response()
        }
        _ => s3_error(StatusCode::BAD_REQUEST, "NotImplemented"),
    }
}

fn pattern(size: usize) -> Vec<u8> {
    (0..size).map(|i| (i * 7 + i / 251) as u8).collect()
}

#[tokio::test(start_paused = true)]
async fn a_large_full_backup_response_can_outlast_a_range_but_must_keep_sending_bytes() {
    const MIB: usize = 1024 * 1024;
    let size = 1024 * MIB as u64;
    let block = Bytes::from(vec![0; 8 * MIB]);
    let body = Body::from_stream(futures_util::stream::unfold(128, move |remaining| {
        let block = block.clone();
        async move {
            if remaining == 0 {
                return None;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
            Some((Ok::<_, std::io::Error>(block), remaining - 1))
        }
    }));
    let timeout = backup_range_timeout(0, size);
    let began = tokio::time::Instant::now();
    let mut body = timed_body(body, size, IDLE, timeout);
    let received = tokio::time::timeout(timeout, async {
        let mut received = 0u64;
        while let Some(frame) = body.frame().await {
            received += frame.unwrap().into_data().unwrap().len() as u64;
        }
        received
    })
    .await
    .unwrap();
    assert_eq!(received, size);
    assert!(began.elapsed() > backup_range_timeout(8 * MIB as u64, size));
    assert_eq!(backup_range_timeout(0, u64::MAX), FULL_TRANSFER_CAP);

    let stalled = Body::from_stream(futures_util::stream::unfold((), |()| async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        Some((Ok::<_, std::io::Error>(Bytes::new()), ()))
    }));
    let mut stalled = timed_body(stalled, size, IDLE, timeout);
    let began = tokio::time::Instant::now();
    loop {
        if stalled.frame().await.unwrap().is_err() {
            assert!(began.elapsed() <= IDLE + Duration::from_millis(1));
            break;
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_download_from_a_slow_store_may_take_longer_than_two_minutes_while_it_keeps_sending() {
    const MIB: usize = 1024 * 1024;
    // 150 MiB at a little under 1 MiB a second: about three minutes, each frame well within IDLE.
    let size = 150 * MIB as u64;
    let block = Bytes::from(vec![0; MIB]);
    let body = Body::from_stream(futures_util::stream::unfold(150, move |remaining| {
        let block = block.clone();
        async move {
            if remaining == 0 {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(1200)).await;
            Some((Ok::<_, std::io::Error>(block), remaining - 1))
        }
    }));
    assert_eq!(download_timeout(size), TIMEOUT + Duration::from_secs(150));
    assert_eq!(download_timeout(1), TIMEOUT + Duration::from_secs(1));
    assert_eq!(download_timeout(u64::MAX), FULL_TRANSFER_CAP);
    let began = tokio::time::Instant::now();
    let mut body = timed_body(body, size, IDLE, download_timeout(size));
    let mut received = 0u64;
    while let Some(frame) = body.frame().await {
        received += frame.expect("the download is not cut off").into_data().unwrap().len() as u64;
    }
    assert_eq!(received, size);
    assert!(began.elapsed() > TIMEOUT, "it outlasted the old flat budget");
}

#[test]
fn the_client_stores_reads_ranges_and_deletes_with_signed_requests() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config("prefix with space"));
    let key = client.object_key("kg2file");
    client.put(&key, Bytes::from_static(b"hello, bucket")).unwrap();
    assert_eq!(s3.object("prefix with space/kg2file").unwrap(), b"hello, bucket");
    assert_eq!(client.get_range(&key, 7, 12).unwrap(), b"bucket");
    client.delete(&key).unwrap();
    // A delete of what is gone is not an error; a read of it is the store's own "removed".
    client.delete(&key).unwrap();
    let gone = client.get_range(&key, 0, 1).unwrap_err();
    assert!(gone.to_string().contains("File removed"), "{gone:#}");
    // A wrong secret is refused by the bucket, and the refusal says so.
    let mut wrong = s3.config("p");
    wrong.secret_access_key = "not-it".into();
    let refused = S3Client::new(wrong).put("p/x", Bytes::from_static(b"x")).unwrap_err();
    assert!(refused.to_string().contains("SignatureDoesNotMatch"), "{refused:#}");
    let mock = s3.state.lock().unwrap();
    assert_eq!(mock.bad_signatures, 1);
    let put = format!("PUT /{}/prefix%20with%20space/kg2file", s3.bucket);
    assert!(mock.log.contains(&put), "{:?}", mock.log);
}

#[test]
fn a_large_object_goes_up_in_parts() {
    let s3 = mock_s3();
    let mut config = s3.config("");
    config.multipart_threshold = 1024;
    config.part_bytes = 1000;
    let client = S3Client::new(config);
    let bytes = pattern(2_500);
    client
        .put_multipart(
            "big",
            2_500,
            |_| Ok(()),
            |offset, length| Ok(bytes[offset as usize..(offset + length) as usize].to_vec()),
        )
        .unwrap();
    assert_eq!(s3.object("big").unwrap(), bytes);
    let puts: Vec<_> = s3.log().into_iter().filter(|l| l.starts_with("PUT")).collect();
    assert_eq!(puts.len(), 3, "{puts:?}");
    // A part that fails to read aborts the upload, and nothing is left behind.
    let failed = client.put_multipart(
        "broken",
        2_500,
        |_| Ok(()),
        |offset, _| {
            anyhow::ensure!(offset == 0, "the file went away");
            Ok(vec![0; 1000])
        },
    );
    assert!(failed.is_err());
    assert!(s3.object("broken").is_none());
    assert!(s3.state.lock().unwrap().uploads.is_empty());
    assert!(s3.log().last().unwrap().starts_with("DELETE /") && s3.log().last().unwrap().contains("uploadId="));
}

// ----- Stored files in the bucket, end to end -----

fn count(w: &World, sql: &str) -> i64 {
    w.app.store.read(|r| Ok(r.conn().query_row(sql, [], |row| row.get(0))?)).unwrap()
}

/// A file stored as the small-upload route stores one and attached to a page, so its owner may download it.
pub(crate) fn attached(w: &World, bytes: &[u8]) -> (String, String) {
    let doc = w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Page", "markdown": "", "createdBy": w.me, "updatedBy": w.me,
                "updatedAt": crate::functions::now_ms(), "archived": false }),
    );
    let path = storage::new_path();
    let id = w
        .app
        .store
        .write(|wr| {
            storage::put_bytes(wr, &path, bytes)?;
            storage::record_upload(
                wr,
                &UploadRecord {
                    path: path.clone(),
                    store: "postgres".into(),
                    key: path.clone(),
                    workspace_id: w.ws.clone(),
                    owner: w.me.clone(),
                    size: bytes.len() as u64,
                    sha256: String::new(),
                    content_type: Some("application/pdf".into()),
                    grant: None,
                },
            )
        })
        .unwrap();
    let file = w.ok(&w.owner, "filesAccess:attach", json!({ "docId": doc, "storageId": id, "name": "f.pdf" }));
    (id, file["url"].as_str().unwrap().to_owned())
}

async fn download(app: &Arc<App>, url: &str, range: Option<&str>) -> (StatusCode, Vec<u8>) {
    let at = url.find("/api/").map_or(url, |i| &url[i..]);
    let mut req = Request::builder().uri(at);
    if let Some(range) = range {
        req = req.header(header::RANGE, range);
    }
    let answer = storage::serve_file(State(app.clone()), req.body(Body::empty()).unwrap()).await;
    let status = answer.status();
    (status, axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap().to_vec())
}

fn offload(w: &World) -> Offloaded {
    storage::offload_pass(&w.app, &mut OffloadState::default()).unwrap()
}

/// An app with the mock as its object store, deleting unreferenced objects at once (no grace).
fn with_store(w: &World, config: S3Config) {
    w.app.install_blob_store(config);
    w.app.set_blob_delete_grace(std::time::Duration::ZERO);
}

#[tokio::test]
async fn a_download_offloaded_after_the_headers_releases_its_reader_before_the_get() {
    let s3 = mock_s3();
    let w = World::new("s3-reader");
    with_store(&w, s3.config("ws/one"));
    let bytes = pattern(128);
    let (_, url) = attached(&w, &bytes);
    let req = Request::builder().uri(&url[url.find("/api/").unwrap()..]).header(header::RANGE, "bytes=5-9");
    let answer = storage::serve_file(State(w.app.clone()), req.body(Body::empty()).unwrap()).await;
    assert_eq!(answer.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(offload(&w).uploaded, 1);

    // Mark the next reader with a connection-local setting. The bucket should find it back in the pool.
    w.app.store.read(|r| Ok(r.conn().pragma_update(None, "cache_size", 1234)?)).unwrap();
    let app = w.app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    s3.state.lock().unwrap().before_get = Some(Box::new(move || {
        let value =
            app.store.read(|r| Ok(r.conn().query_row("pragma cache_size", [], |row| row.get::<_, i64>(0))?)).unwrap();
        tx.send(value).unwrap();
    }));
    let part = axum::body::to_bytes(answer.into_body(), 128).await.unwrap();
    assert_eq!(part[..], bytes[5..=9]);
    assert_eq!(rx.try_recv().unwrap(), 1234);
}

#[tokio::test]
async fn stored_files_move_to_the_bucket_and_are_read_copied_and_deleted_there() {
    let s3 = mock_s3();
    let w = World::new("s3-offload");
    with_store(&w, s3.config("ws/one"));
    let bytes = pattern(storage::ATTACHMENT_CHUNK_BYTES + 12_345);
    let (id, url) = attached(&w, &bytes);
    let path =
        w.app.store.read(|r| Ok(r.get(Table::Storage, &id)?.unwrap()["path"].as_str().unwrap().to_owned())).unwrap();

    // Before the offloader runs, the bytes are only in the store, and download from there.
    assert_eq!(download(&w.app, &url, None).await, (StatusCode::OK, bytes.clone()));
    assert_eq!(offload(&w), Offloaded { uploaded: 1, deleted: 0 });
    let object = format!("ws/one/{id}");
    assert_eq!(s3.object(&object).unwrap(), bytes);
    assert_eq!(count(&w, &format!("select count(*) from fileChunks where id = '{path}'")), 0);
    assert_eq!(count(&w, "select count(*) from blobObjects"), 1);
    // A second pass has nothing to do.
    assert_eq!(offload(&w), Offloaded::default());

    // Downloads stream from the bucket, whole or in a range; the store's own reads reach it too.
    assert_eq!(download(&w.app, &url, None).await, (StatusCode::OK, bytes.clone()));
    let (status, part) = download(&w.app, &url, Some("bytes=1048570-1048580")).await;
    assert_eq!((status, part), (StatusCode::PARTIAL_CONTENT, bytes[1_048_570..=1_048_580].to_vec()));
    let size = bytes.len() as u64;
    assert_eq!(w.app.store.read(|r| storage::read_range(r, &path, size, 5, 9)).unwrap(), bytes[5..=9]);
    let (got_size, digest) = w.app.store.read(|r| storage::describe_sync_blob(r, &id)).unwrap();
    assert_eq!((got_size, digest.to_vec()), (size, Sha256::digest(&bytes).to_vec()));

    // A copy shares the object: no bytes move, and removing the original leaves the copy whole.
    let copy = w
        .app
        .store
        .write(|wr| storage::copy_stored_file(wr, &w.app, &id, &w.ws, &w.me, storage::Limits::default()))
        .unwrap();
    let copy_path =
        w.app.store.read(|r| Ok(r.get(Table::Storage, &copy)?.unwrap()["path"].as_str().unwrap().to_owned())).unwrap();
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 0);
    assert_eq!(offload(&w), Offloaded::default());
    assert!(s3.object(&object).is_some());
    assert_eq!(w.app.store.read(|r| storage::read_range(r, &copy_path, size, 0, size - 1)).unwrap(), bytes);

    // A delete that rolls back asks nothing of the bucket.
    let rolled: anyhow::Result<()> = w.app.store.write(|wr| {
        storage::delete(wr, &copy)?;
        anyhow::bail!("changed my mind")
    });
    assert!(rolled.is_err());
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 0);

    // Removing the last file naming the object deletes it, once that write has committed.
    w.app.store.write(|wr| storage::delete(wr, &copy)).unwrap();
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 1);
    assert!(s3.object(&object).is_some());
    assert_eq!(offload(&w), Offloaded { uploaded: 0, deleted: 1 });
    assert!(s3.object(&object).is_none());
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 0);
    assert_eq!(s3.state.lock().unwrap().bad_signatures, 0);
}

#[tokio::test]
async fn a_large_stored_file_goes_up_in_parts_and_a_removed_one_leaves_nothing() {
    let s3 = mock_s3();
    let w = World::new("s3-multipart");
    let mut config = s3.config("");
    config.multipart_threshold = storage::ATTACHMENT_CHUNK_BYTES as u64;
    config.part_bytes = 5 * 1024 * 1024;
    with_store(&w, config);
    let bytes = pattern(11 * 1024 * 1024 + 17);
    let (id, url) = attached(&w, &bytes);
    // An empty file is offloaded too.
    let (empty, empty_url) = attached(&w, b"");
    assert_eq!(offload(&w), Offloaded { uploaded: 2, deleted: 0 });
    assert_eq!(s3.object(&id).unwrap(), bytes);
    assert_eq!(s3.object(&empty).unwrap(), b"");
    assert_eq!(s3.log().iter().filter(|l| l.contains("partNumber=")).count(), 3);
    let (status, got) = download(&w.app, &url, None).await;
    assert_eq!((status, got.len()), (StatusCode::OK, bytes.len()));
    assert_eq!(got, bytes);
    assert_eq!(download(&w.app, &empty_url, None).await, (StatusCode::OK, Vec::new()));
    // The unclaimed-file sweep still finds offloaded files: their bytes are kept, in the bucket.
    let remote = w.app.store.read(|r| storage::remote_bytes_sql(r, "'x'")).unwrap();
    assert!(remote.contains("blobObjects"));
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    w.app.store.write(|wr| storage::delete(wr, &empty)).unwrap();
    assert_eq!(offload(&w), Offloaded { uploaded: 0, deleted: 2 });
    assert!(s3.state.lock().unwrap().objects.is_empty());
}

#[tokio::test]
async fn without_an_object_store_nothing_changes() {
    let w = World::new("s3-none");
    let (id, url) = attached(&w, b"kept in the store");
    assert_eq!(offload(&w), Offloaded::default());
    assert_eq!(download(&w.app, &url, None).await, (StatusCode::OK, b"kept in the store".to_vec()));
    // The tables the offloader keeps are never made.
    assert_eq!(count(&w, "select count(*) from sqlite_master where name in ('blobObjects', 'blobDeletes')"), 0);
    assert!(w.app.store.read(|r| storage::remote_object(r, &id)).unwrap().is_none());
}

// ----- Isolation, answers checked, and an offloader that heals (the review's findings) -----

#[test]
fn every_key_must_lie_inside_the_workspace_prefix() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config("ws/one"));
    for bad in [
        "",
        "/ws/one/x",
        "ws/one",
        "ws/one/",
        "ws/one//x",
        "ws/one/../two/x",
        "ws/one/./x",
        "ws/two/x",
        "ws/onex/y",
        "ws/one/x\u{0}",
        "ws/one/x\ny",
    ] {
        assert!(client.check_key(bad).is_err(), "{bad:?} was taken");
        assert!(client.put(bad, Bytes::from_static(b"x")).is_err(), "{bad:?} was written");
        assert!(client.get_range(bad, 0, 0).is_err());
        assert!(client.delete(bad).is_err());
        assert!(client.head(bad).is_err());
    }
    assert!(client.check_key(&"a".repeat(2000)).is_err());
    client.check_key("ws/one/kg2abc").unwrap();
    // None of those reached the bucket.
    assert!(s3.log().is_empty(), "{:?}", s3.log());
    // A listing must name a prefix inside this one's.
    assert!(client.list("ws/two/").is_err());
    // With no prefix, only the plain-segment rules hold.
    let bare = S3Client::new(s3.config(""));
    bare.check_key("kg2abc").unwrap();
    assert!(bare.check_key("../kg2abc").is_err());
    // A prefix that is not plain segments is refused at configuration.
    for prefix in ["a/../b", "a//b", "a/./b"] {
        let got = S3Config::from_env(env(&[
            ("KRNL_BLOB_BACKEND", "s3"),
            ("KRNL_S3_ENDPOINT", "https://r2.example"),
            ("KRNL_S3_BUCKET", "krnl-blobs"),
            ("KRNL_S3_PREFIX", prefix),
            ("KRNL_S3_ACCESS_KEY_ID", "AKID"),
            ("KRNL_S3_SECRET_ACCESS_KEY", "secret"),
        ]));
        assert!(got.is_err(), "{prefix:?}");
    }
}

#[test]
fn a_client_is_found_only_by_its_own_database_and_exact_bucket() {
    let s3 = mock_s3();
    let db = std::path::PathBuf::from(format!("/tmp/krnl-registry-test-{}.db", BUCKETS.fetch_add(1, Ordering::SeqCst)));
    register(&db, Arc::new(S3Client::new(s3.config("p"))));
    assert!(client_for(Some(&db), &s3.bucket).is_ok());
    // Another bucket's name never falls back to this client.
    assert!(client_for(Some(&db), "some-other-bucket").is_err());
    // Another database never reaches this client.
    assert!(client_for(Some(std::path::Path::new("/tmp/another.db")), &s3.bucket).is_err());
    assert!(client_for(None, &s3.bucket).is_err());
}

#[test]
fn answers_that_do_not_say_what_was_asked_are_errors() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config(""));
    client.put("obj", Bytes::from(pattern(100))).unwrap();
    assert_eq!(client.get_range("obj", 10, 19).unwrap(), pattern(100)[10..20].to_vec());
    assert_eq!(client.head("obj").unwrap(), Some(100));
    assert_eq!(client.head("missing").unwrap(), None);
    s3.state.lock().unwrap().wrong_range = true;
    let err = client.get_range("obj", 10, 19).unwrap_err();
    assert!(format!("{err:#}").contains("changed"), "{err:#}");
    s3.state.lock().unwrap().wrong_range = false;
    s3.state.lock().unwrap().short_by = 3;
    assert!(client.get_range("obj", 10, 19).is_err());
    s3.state.lock().unwrap().short_by = 0;
    // A 200 with an error document is not a completed multipart upload.
    let mut config = s3.config("");
    config.part_bytes = 1000;
    let client = S3Client::new(config);
    s3.state.lock().unwrap().complete_with_error = true;
    let bytes = pattern(2_500);
    let err = client
        .put_multipart("big", 2_500, |_| Ok(()), |o, l| Ok(bytes[o as usize..(o + l) as usize].to_vec()))
        .unwrap_err();
    assert!(format!("{err:#}").contains("InternalError"), "{err:#}");
    assert!(s3.object("big").is_none());
    assert!(check_completed(200, b"<CompleteMultipartUploadResult></CompleteMultipartUploadResult>").is_err());
    assert!(check_completed(200, b"<CompleteMultipartUploadResult><ETag>\"e\"</ETag></CompleteMultipartUploadResult>")
        .is_ok());
    // Anything after the result, an error document most of all, is not a completion.
    assert!(check_completed(
        200,
        b"<CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult><Error/>"
    )
    .is_err());
    assert!(check_completed(
        200,
        b"<Error><Code>X</Code></Error><CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult>"
    )
    .is_err());
}

#[test]
fn a_multipart_completion_is_read_strictly() {
    let ok = |body: &str| check_completed(200, body.as_bytes()).is_ok();
    assert!(ok("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<CompleteMultipartUploadResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><Location>l</Location><Bucket>b</Bucket><Key>k</Key><ETag>&quot;3858f62230ac3c915f300c664312c11f-9&quot;</ETag></CompleteMultipartUploadResult>"));
    for bad in [
        "",
        "<ETag>\"e\"</ETag>",
        "<CompleteMultipartUploadResultX><ETag>e</ETag></CompleteMultipartUploadResultX>",
        "<CompleteMultipartUploadResult><ETag>e</ETag>",
        "<CompleteMultipartUploadResult><ETag></ETag></CompleteMultipartUploadResult>",
        "<CompleteMultipartUploadResult><ETag>&quot;&quot;</ETag></CompleteMultipartUploadResult>",
        "<CompleteMultipartUploadResult><Key>k</Key></CompleteMultipartUploadResult>",
        "<CompleteMultipartUploadResult><ETag>e</ETag><Error><Code>X</Code></Error></CompleteMultipartUploadResult>",
        "<Wrapper><CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult></Wrapper>",
        "<CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult><CompleteMultipartUploadResult><ETag>f</ETag></CompleteMultipartUploadResult>",
        "<?xml version=\"1.0\"<CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult>",
        // An ETag (or a whole result) inside a comment is no ETag.
        "<CompleteMultipartUploadResult><!-- <ETag>e</ETag> --></CompleteMultipartUploadResult>",
        "<CompleteMultipartUploadResult><!--<ETag>e</ETag>--><Key>k</Key></CompleteMultipartUploadResult>",
        "<!-- <CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult> --><Error><Code>X</Code></Error>",
        "<CompleteMultipartUploadResult><!-- <ETag>e</ETag></CompleteMultipartUploadResult>",
        "<CompleteMultipartUploadResult><![CDATA[<ETag>e</ETag>]]></CompleteMultipartUploadResult>",
    ] {
        assert!(!ok(bad), "taken as a completion: {bad:?}");
    }
    // A comment beside the real ETag is set aside, an error in one too.
    assert!(ok("<CompleteMultipartUploadResult><!-- note --><ETag>e</ETag></CompleteMultipartUploadResult>"));
    assert!(ok("<CompleteMultipartUploadResult><!-- <Error> --><ETag>e</ETag></CompleteMultipartUploadResult>"));
    assert!(check_completed(200, b"\xff<CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult>")
        .is_err());
    assert!(
        check_completed(500, b"<CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult>").is_err()
    );
}

#[test]
fn a_ranged_read_of_an_object_of_another_size_than_recorded_is_refused() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config("ws"));
    client.put("ws/sized", Bytes::from(pattern(100))).unwrap();
    assert_eq!(client.get_range_of("ws/sized", 10, 19, Some(100)).unwrap(), pattern(100)[10..20].to_vec());
    for recorded in [50, 101] {
        let err = client.get_range_of("ws/sized", 10, 19, Some(recorded)).unwrap_err();
        assert!(format!("{err:#}").contains("recorded as"), "{recorded}: {err:#}");
    }
}

#[test]
fn a_content_range_must_name_exactly_the_bytes_asked_for_inside_the_object() {
    let check = |h: &str, start, end, got| check_content_range(Some(h), start, end, got, None);
    assert!(check("bytes 10-19/100", 10, 19, Some(10)).is_ok());
    assert!(check("bytes 0-0/1", 0, 0, Some(1)).is_ok());
    assert!(check("bytes 10-19/100", 10, 19, None).is_ok());
    // The end at or past the total, a reversed span, a short or long body, another span, odd numbers.
    for (h, got) in [
        ("bytes 10-19/19", Some(10)),
        ("bytes 10-19/10", Some(10)),
        ("bytes 19-10/100", Some(10)),
        ("bytes 10-19/100", Some(9)),
        ("bytes 10-19/100", Some(11)),
        ("bytes 11-19/100", Some(9)),
        ("bytes 10-19/*", Some(10)),
        ("bytes +10-19/100", Some(10)),
        ("bytes 10-19/-1", Some(10)),
        ("bytes 10-19", Some(10)),
        ("items 10-19/100", Some(10)),
    ] {
        assert!(check(h, 10, 19, got).is_err(), "taken: {h} with {got:?} bytes");
    }
    assert!(check_content_range(None, 0, 1, None, None).is_err());
    // The object's total must be the size recorded for it, when one was.
    assert!(check_content_range(Some("bytes 10-19/100"), 10, 19, Some(10), Some(100)).is_ok());
    for recorded in [99, 101, 20] {
        let err = check_content_range(Some("bytes 10-19/100"), 10, 19, Some(10), Some(recorded)).unwrap_err();
        assert!(err.to_string().contains("recorded as"), "{recorded}: {err}");
    }
}

#[test]
fn a_listing_follows_its_pages_and_stays_in_its_prefix() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config("ws"));
    for n in 0..5 {
        client.put(&format!("ws/backups/b{n}"), Bytes::from(vec![n as u8; n + 1])).unwrap();
    }
    client.put("ws/other", Bytes::from_static(b"x")).unwrap();
    let listed = client.list("ws/backups/").unwrap();
    assert_eq!(listed.len(), 5);
    assert_eq!(listed[4], Listed { key: "ws/backups/b4".into(), size: 5, last_modified: None });
}

#[tokio::test]
async fn a_stalled_download_ends_with_an_error_instead_of_hanging() {
    // A server that sends its headers and a few bytes, then nothing.
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut s, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = s.read(&mut buf).await;
        s.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-99/100\r\nContent-Length: 100\r\n\r\nabc")
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
    });
    let url = Url::parse(&format!("http://{addr}/b/k")).unwrap();
    let response = exchange(&url, "GET", &[], Bytes::new()).await.unwrap();
    let body =
        timed_body(response.into_body(), 100, std::time::Duration::from_millis(200), std::time::Duration::from_secs(5));
    let started = std::time::Instant::now();
    let read = axum::body::to_bytes(body, usize::MAX).await;
    assert!(read.is_err(), "a stalled body read as whole");
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
}

/// The offloader looks every few seconds for as long as the core runs.
#[tokio::test]
async fn looking_for_files_to_move_does_not_read_the_ones_that_have_moved() {
    use krnl_store::rusqlite::ffi::sqlite3_progress_handler;
    use std::cell::Cell;
    use std::ffi::{c_int, c_void};

    thread_local! { static TENS_OF_STEPS: Cell<u32> = const { Cell::new(0) }; }
    unsafe extern "C" fn count_steps(_: *mut c_void) -> c_int {
        TENS_OF_STEPS.with(|count| count.set(count.get() + 1));
        0
    }

    let s3 = mock_s3();
    let w = World::new("s3-look");
    with_store(&w, s3.config("ws"));
    offload(&w);
    w.app
        .store
        .write(|t| {
            t.conn().execute(
                "with recursive moved(n) as (select 1 union all select n + 1 from moved where n < 2000)
                 insert into _storage (id, created, doc)
                 select 'moved' || n, n, json_object('store', 'postgres', 'key', 'moved' || n, 'size', 9) from moved",
                [],
            )?;
            t.conn().execute(
                "insert into blobObjects (key, bucket, object, size, sha256, at)
                 select id, 'bucket', 'ws/' || id, 9, '', 0 from _storage where id like 'moved%'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    let client = w.app.blobs.get().unwrap();
    let look = || {
        let found = w.app.store.read(|r| {
            TENS_OF_STEPS.set(0);
            // This read owns the connection, and the callback uses only thread-local state.
            let conn = unsafe { r.conn().handle() };
            unsafe { sqlite3_progress_handler(conn, 10, Some(count_steps), std::ptr::null_mut()) };
            let found = storage::waiting_files(r, client, 16);
            unsafe { sqlite3_progress_handler(conn, 0, None, std::ptr::null_mut()) };
            found
        });
        (found.unwrap(), TENS_OF_STEPS.get() * 10)
    };

    let (found, steps) = look();
    assert!(found.is_empty());
    assert!(steps < 200, "finding nothing took at least {steps} SQLite VM steps for 2000 moved files");

    let (id, _) = attached(&w, b"still here");
    assert_eq!(look().0.into_iter().map(|(id, _, size)| (id, size)).collect::<Vec<_>>(), [(id, 10)]);
}

#[tokio::test]
async fn an_object_store_that_was_down_is_caught_up_with_without_a_restart() {
    let s3 = mock_s3();
    let w = World::new("s3-backoff");
    with_store(&w, s3.config("ws"));
    let (id, _) = attached(&w, b"comes back later");
    let mut state = OffloadState::default();
    s3.state.lock().unwrap().fail_next = 1;
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded::default());
    assert_eq!(state.attempts(&id), 1);
    // Waiting out its backoff, the next pass leaves it alone (it may delete whatever the failed upload
    // left in the bucket: that object was never recorded).
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().uploaded, 0);
    assert_eq!(state.attempts(&id), 1);
    assert!(s3.object(&format!("ws/{id}")).is_none());
    // Once it is due again, it goes up: nothing stays skipped for the life of the process.
    state.make_due();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded { uploaded: 1, deleted: 0 });
    assert_eq!(state.attempts(&id), 0);
    assert_eq!(s3.object(&format!("ws/{id}")).unwrap(), b"comes back later");
}

#[tokio::test]
async fn an_upload_whose_record_never_committed_is_found_and_deleted() {
    let s3 = mock_s3();
    let w = World::new("s3-reconcile");
    with_store(&w, s3.config("ws"));
    let (id, url) = attached(&w, b"uploaded, never recorded");
    crate::storage::tests::FAIL_OFFLOAD_COMMIT.with(|f| f.set(true));
    let mut state = OffloadState::default();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded::default());
    // The object went up, but the store still holds the bytes and no row names the object.
    assert!(s3.object(&format!("ws/{id}")).is_some());
    assert_eq!(count(&w, "select count(*) from blobUploads"), 1);
    assert_eq!(count(&w, "select count(*) from blobObjects"), 0);
    // The file is removed before the offloader tries again: the next pass finds the orphan and deletes it.
    let doc_free = w.app.store.write(|wr| storage::delete(wr, &id));
    doc_free.unwrap();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded { uploaded: 0, deleted: 1 });
    assert!(s3.object(&format!("ws/{id}")).is_none());
    assert_eq!(count(&w, "select count(*) from blobUploads"), 0);
    let _ = url;
}

#[tokio::test]
async fn an_object_a_live_row_names_is_never_deleted_and_deletes_wait_out_the_grace() {
    let s3 = mock_s3();
    let w = World::new("s3-gc");
    w.app.install_blob_store(s3.config("ws"));
    // The default grace: an object no row names stays.
    let (id, _) = attached(&w, b"kept for the backups");
    assert_eq!(offload(&w).uploaded, 1);
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 1);
    assert_eq!(offload(&w).deleted, 0);
    assert!(s3.object(&format!("ws/{id}")).is_some(), "an object went before its grace");
    // A delete noted for an object a row names again (here, put back by hand) never reaches the bucket.
    w.app.set_blob_delete_grace(std::time::Duration::ZERO);
    w.app
        .store
        .write(|wr| {
            wr.conn().execute(
                "insert into blobObjects (key, bucket, object, size, sha256, at) values ('k2', ?1, ?2, 1, 'x', 0)",
                krnl_store::rusqlite::params![s3.bucket, format!("ws/{id}")],
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(offload(&w).deleted, 0);
    assert!(s3.object(&format!("ws/{id}")).is_some(), "an object a live row names was deleted");
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 0);
    // A row naming another bucket is never read through this core's client.
    w.app
        .store
        .write(|wr| {
            wr.conn().execute("update blobObjects set bucket = 'someone-elses' where key = 'k2'", [])?;
            Ok(())
        })
        .unwrap();
    let foreign = w.app.store.read(|r| storage::read_range(r, "k2", 1, 0, 0));
    assert!(foreign.is_err() || foreign.unwrap().is_empty());
}

// ----- Round 2: abandoned multipart uploads, legacy rows' bucket, and deletes the backups still need -----

#[tokio::test]
async fn an_abandoned_multipart_upload_is_aborted_in_the_bucket_and_an_abort_that_fails_is_tried_again() {
    let s3 = mock_s3();
    let w = World::new("s3-abandoned");
    let mut config = s3.config("ws");
    config.multipart_threshold = storage::ATTACHMENT_CHUNK_BYTES as u64;
    config.part_bytes = 5 * 1024 * 1024;
    with_store(&w, config.clone());
    // An offload that goes up in parts notes its upload id as soon as the upload starts.
    let bytes = pattern(6 * 1024 * 1024);
    let (id, _) = attached(&w, &bytes);
    crate::storage::tests::FAIL_OFFLOAD_COMMIT.with(|f| f.set(true));
    let mut state = OffloadState::default();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded::default());
    assert_eq!(count(&w, "select count(*) from blobUploads where upload_id is not null"), 1);
    // That one completed: its abort finds no upload (fine), and the object no row names is deleted.
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded { uploaded: 0, deleted: 1 });
    assert_eq!(count(&w, "select count(*) from blobUploads"), 0);

    // One the process stopped in the middle of: parts in the bucket, no object, and its id noted.
    let client = S3Client::new(config);
    let open = |object: &str| {
        let upload_id = client.start_multipart(object).unwrap();
        w.app
            .store
            .write(|wr| {
                wr.conn().execute(
                    "insert into blobUploads (bucket, object, at, upload_id) values (?1, ?2, 0, ?3)",
                    krnl_store::rusqlite::params![s3.bucket, object, upload_id],
                )?;
                Ok(())
            })
            .unwrap();
        upload_id
    };
    let first = open("ws/stopped");
    assert_eq!(s3.state.lock().unwrap().uploads.len(), 1);
    // The store is down: the abort fails, and the note stays for the next pass.
    s3.state.lock().unwrap().fail_next = 1000;
    storage::offload_pass(&w.app, &mut state).unwrap();
    assert_eq!(count(&w, "select count(*) from blobUploads"), 1);
    assert!(s3.state.lock().unwrap().uploads.contains_key(&first));
    // Back up: the upload is aborted, its parts go, and so does the note.
    s3.state.lock().unwrap().fail_next = 0;
    storage::offload_pass(&w.app, &mut state).unwrap();
    assert!(s3.state.lock().unwrap().uploads.is_empty(), "an abandoned upload's parts were left in the bucket");
    assert!(s3.log().iter().any(|l| l.starts_with("DELETE /") && l.contains("ws/stopped") && l.contains(&first)));
    assert_eq!(count(&w, "select count(*) from blobUploads"), 0);
}

/// A row as today's hosted backend writes one (`store: "r2"`), attached to a page; its bytes are only in
/// the bucket.
fn legacy_attached(w: &World, key: &str, bucket: Option<&str>, size: u64) -> String {
    let doc = w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Page", "markdown": "", "createdBy": w.me, "updatedBy": w.me,
                "updatedAt": crate::functions::now_ms(), "archived": false }),
    );
    let mut row = json!({ "store": "r2", "key": key, "path": key, "size": size, "workspaceId": w.ws,
        "owner": w.me, "contentType": "application/pdf" });
    if let Some(bucket) = bucket {
        row["bucket"] = json!(bucket);
    }
    let id = w.put(Table::Storage, row);
    let file = w.ok(&w.owner, "filesAccess:attach", json!({ "docId": doc, "storageId": id, "name": "f.pdf" }));
    file["url"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn a_legacy_hosted_file_is_read_only_from_the_bucket_it_is_bound_to() {
    let s3 = mock_s3();
    let bytes = pattern(4000);
    s3.state.lock().unwrap().objects.insert("ws/legacy".into(), bytes.clone());
    s3.state.lock().unwrap().objects.insert("elsewhere/legacy".into(), bytes.clone());
    // Not bound: the row names no bucket, and the operator named none for such rows.
    let w = World::new("s3-legacy-unbound");
    with_store(&w, s3.config("ws"));
    let url = legacy_attached(&w, "ws/legacy", None, 4000);
    let (status, body) = download(&w.app, &url, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_ne!(body, bytes);
    // Nor does the row's own word, even when it names this very bucket: only the operator's binds it.
    let url = legacy_attached(&w, "ws/legacy", Some(&s3.bucket), 4000);
    let (status, body) = download(&w.app, &url, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_ne!(body, bytes);
    assert!(!s3.log().iter().any(|l| l.contains("ws/legacy")), "an unbound legacy row reached the bucket");

    // Bound by KRNL_S3_LEGACY_BUCKET.
    let w = World::new("s3-legacy-bound");
    let mut config = s3.config("ws");
    config.legacy_bucket = Some(s3.bucket.clone());
    with_store(&w, config);
    let url = legacy_attached(&w, "ws/legacy", None, 4000);
    assert_eq!(download(&w.app, &url, None).await, (StatusCode::OK, bytes.clone()));
    let url = legacy_attached(&w, "ws/legacy", Some(&s3.bucket), 4000);
    assert_eq!(download(&w.app, &url, None).await, (StatusCode::OK, bytes.clone()));
    // Never another bucket's row, or a key outside this core's prefix.
    for (key, bucket) in
        [("ws/legacy", Some("someone-elses")), ("elsewhere/legacy", None), ("ws/../elsewhere/legacy", None)]
    {
        let url = legacy_attached(&w, key, bucket, 4000);
        let (status, body) = download(&w.app, &url, None).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{key} {bucket:?}");
        assert_ne!(body, bytes, "{key} {bucket:?}");
    }
    assert!(!s3.log().iter().any(|l| l.contains("elsewhere")), "a key outside the prefix reached the bucket");
}

#[tokio::test]
async fn an_object_a_kept_backup_still_names_is_not_deleted_until_no_backup_does() {
    let s3 = mock_s3();
    let w = World::new("s3-gc-backups");
    with_store(&w, s3.config("ws"));
    w.app.install_maintenance([6; 32]).unwrap();
    let backups = crate::backup::BackupConfig {
        backoff: std::time::Duration::from_millis(1),
        ..crate::backup::BackupConfig::new(std::time::Duration::from_secs(3600), 1).unwrap()
    };
    w.app.install_backups(backups.clone()).unwrap();
    let (id, _) = attached(&w, b"named by a backup");
    assert_eq!(offload(&w).uploaded, 1);
    let object = format!("ws/{id}");
    // A backup made while the file was live names its object.
    crate::backup::backup_once(&w.app, &backups).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    assert_eq!(offload(&w).deleted, 0);
    assert!(s3.object(&object).is_some(), "an object a kept backup names was deleted");
    assert_eq!(count(&w, "select count(*) from blobDeletes"), 1);
    // Once the only backup kept was made after the delete, the object goes.
    std::thread::sleep(std::time::Duration::from_millis(5));
    let newer = crate::backup::backup_once(&w.app, &backups).unwrap();
    assert_eq!(newer.pruned, 1);
    assert_eq!(offload(&w).deleted, 1);
    assert!(s3.object(&object).is_none());

    // A listing of the backups that cannot be made keeps the object, until one can.
    let (id, _) = attached(&w, b"deleted while the store is down");
    assert_eq!(offload(&w).uploaded, 1);
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    crate::backup::backup_once(&w.app, &backups).unwrap();
    s3.state.lock().unwrap().fail_next = 1000;
    assert_eq!(offload(&w).deleted, 0);
    s3.state.lock().unwrap().fail_next = 0;
    assert!(s3.object(&format!("ws/{id}")).is_some(), "an object went without the backups being listed");
    assert_eq!(offload(&w).deleted, 1);
    assert!(s3.object(&format!("ws/{id}")).is_none());
}

// ----- Round 3: a delete racing a backup's copy, and backups kept with no schedule -----

/// Whether the backup `object` holds a row naming `remote` (it would be restored pointing at it).
fn backup_names(s3: &MockS3, object: &str, key: &[u8; 32], remote: &str) -> bool {
    let dir = test_dir("krnl-s3-backup-");
    let into = dir.path().join("copy.db");
    let client = S3Client::new(s3.config("ws"));
    crate::backup::download_database_for_test(&client, object, &into, key).unwrap();
    let store = krnl_store::Store::open(&into, key).unwrap();
    let named: i64 = store
        .read(|r| {
            Ok(r.conn().query_row("select count(*) from blobObjects where object = ?1", [remote], |row| row.get(0))?)
        })
        .unwrap();
    drop(store);
    named > 0
}

fn backup_objects(s3: &MockS3) -> Vec<String> {
    s3.keys().into_iter().filter(|k| k.ends_with(".krnl-db.zenc")).collect()
}

#[tokio::test]
async fn a_delete_still_open_when_a_backup_starts_is_in_its_copy_or_kept_for_it() {
    let s3 = mock_s3();
    let w = World::new("s3-gc-race");
    with_store(&w, s3.config("ws"));
    let key = [6u8; 32];
    w.app.install_maintenance(key).unwrap();
    let config = crate::backup::BackupConfig {
        backoff: std::time::Duration::from_millis(1),
        ..crate::backup::BackupConfig::new(std::time::Duration::from_secs(3600), 1).unwrap()
    };
    let (id, _) = attached(&w, b"deleted while a backup starts");
    assert_eq!(offload(&w).uploaded, 1);
    let object = format!("ws/{id}");
    // The delete reads its time, then holds its transaction open while a backup starts.
    let (entered_tx, entered) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel::<()>();
    let info = std::thread::scope(|scope| {
        let app = w.app.clone();
        let id2 = id.clone();
        let deleting = scope.spawn(move || {
            app.store
                .write(|wr| {
                    storage::delete(wr, &id2)?;
                    entered_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                })
                .unwrap()
        });
        entered.recv().unwrap();
        let app = w.app.clone();
        let config = config.clone();
        let backing_up = scope.spawn(move || crate::backup::backup_once(&app, &config).unwrap());
        std::thread::sleep(std::time::Duration::from_millis(200));
        // The backup takes its time only once the delete has committed: it has made nothing yet.
        assert!(backup_objects(&s3).is_empty(), "a backup copied the database under a delete still open");
        release.send(()).unwrap();
        deleting.join().unwrap();
        backing_up.join().unwrap()
    });
    let deleted_at = count(&w, "select at from blobDeletes");
    let made = crate::backup::created_ms(&S3Client::new(s3.config("ws")), &info.object).unwrap();
    assert!(deleted_at <= made, "the backup was named for a time before a delete it copied");
    // The backup does not name the object, so the delete goes ahead and the backup is still whole.
    assert!(!backup_names(&s3, &info.object, &key, &object), "the backup copied a row the delete removed");
    assert_eq!(offload(&w).deleted, 1);
    assert!(s3.object(&object).is_none());

    // A delete committed once the backup's time is taken (as one committed after its copy begins) is
    // never taken for one older than it: its object is kept until a later backup.
    let (id, _) = attached(&w, b"deleted during the copy");
    assert_eq!(offload(&w).uploaded, 1);
    let object = format!("ws/{id}");
    let (app, id2) = (w.app.clone(), id.clone());
    crate::backup::tests::BEFORE_COPY.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || app.store.write(|wr| storage::delete(wr, &id2)).unwrap()));
    });
    let info = crate::backup::backup_once(&w.app, &config).unwrap();
    let deleted_at = count(&w, "select at from blobDeletes");
    let made = crate::backup::created_ms(&S3Client::new(s3.config("ws")), &info.object).unwrap();
    assert!(deleted_at >= made, "a delete after the backup's time was stamped before it");
    assert_eq!(offload(&w).deleted, 0);
    assert!(s3.object(&object).is_some());
    std::thread::sleep(std::time::Duration::from_millis(5));
    crate::backup::backup_once(&w.app, &config).unwrap();
    assert_eq!(offload(&w).deleted, 1);
    assert!(s3.object(&object).is_none());
}

#[tokio::test]
async fn backups_left_in_the_bucket_keep_their_objects_with_no_backup_schedule() {
    let s3 = mock_s3();
    let w = World::new("s3-gc-no-schedule");
    with_store(&w, s3.config("ws"));
    w.app.install_maintenance([6; 32]).unwrap();
    // No `install_backups`: this core makes none now, but one was made (by an earlier run, say).
    assert!(w.app.backups.get().is_none());
    let config = crate::backup::BackupConfig {
        backoff: std::time::Duration::from_millis(1),
        ..crate::backup::BackupConfig::new(std::time::Duration::from_secs(3600), 1).unwrap()
    };
    let (id, _) = attached(&w, b"named by a backup left behind");
    assert_eq!(offload(&w).uploaded, 1);
    let object = format!("ws/{id}");
    crate::backup::backup_once(&w.app, &config).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    assert_eq!(offload(&w).deleted, 0);
    assert!(s3.object(&object).is_some(), "an object a retained backup names was deleted with no schedule");
    // A listing that cannot be made keeps it too.
    s3.state.lock().unwrap().fail_next = 1000;
    w.app.backup_gc.forget_listing();
    assert_eq!(offload(&w).deleted, 0);
    s3.state.lock().unwrap().fail_next = 0;
    assert!(s3.object(&object).is_some());
    // Once no backup kept names it, it goes.
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert_eq!(crate::backup::backup_once(&w.app, &config).unwrap().pruned, 1);
    assert_eq!(offload(&w).deleted, 1);
    assert!(s3.object(&object).is_none());
}

#[tokio::test]
async fn a_multipart_upload_whose_abort_failed_is_never_overwritten_by_a_retry() {
    let s3 = mock_s3();
    let w = World::new("s3-abort-kept");
    let mut config = s3.config("ws");
    config.multipart_threshold = storage::ATTACHMENT_CHUNK_BYTES as u64;
    config.part_bytes = 5 * 1024 * 1024;
    with_store(&w, config.clone());
    let bytes = pattern(6 * 1024 * 1024);
    let (id, _) = attached(&w, &bytes);
    let object = format!("ws/{id}");
    // An upload of this very file a stop left open: its parts are in the bucket and its id is noted.
    w.app.store.write(storage::ensure_remote_tables).unwrap();
    let client = S3Client::new(config);
    let first = client.start_multipart(&object).unwrap();
    w.app
        .store
        .write(|wr| {
            wr.conn().execute(
                "insert into blobUploads (bucket, object, at, upload_id) values (?1, ?2, 0, ?3)",
                krnl_store::rusqlite::params![s3.bucket, object, first],
            )?;
            Ok(())
        })
        .unwrap();
    let noted = |w: &World| -> Vec<Option<String>> {
        w.app
            .store
            .read(|r| {
                Ok(r.conn()
                    .prepare("select upload_id from blobUploads")?
                    .query_map([], |row| row.get(0))?
                    .collect::<std::result::Result<_, _>>()?)
            })
            .unwrap()
    };
    // Its abort fails: the file is not offloaded again (which would replace the note), and the note keeps
    // the open upload's id, pass after pass.
    s3.state.lock().unwrap().fail_aborts = true;
    let mut state = OffloadState::default();
    for _ in 0..2 {
        assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap(), Offloaded::default());
        assert_eq!(noted(&w), vec![Some(first.clone())], "the open upload's id was overwritten");
        assert!(s3.state.lock().unwrap().uploads.contains_key(&first));
        assert!(s3.object(&object).is_none(), "the file went up while an earlier upload of it was still open");
    }
    // Once its abort goes through, the note goes, and the file is offloaded in the same pass.
    s3.state.lock().unwrap().fail_aborts = false;
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().uploaded, 1);
    assert!(noted(&w).is_empty());
    assert!(s3.state.lock().unwrap().uploads.is_empty(), "an upload was left open in the bucket");
    assert_eq!(s3.object(&object).unwrap(), bytes);
}

// ----- Round 6: parts sent again, listings that do not end, and deletes that hold up the rest -----

#[test]
fn a_part_or_completion_that_fails_for_a_moment_is_sent_again_not_the_whole_upload() {
    let s3 = mock_s3();
    let mut config = s3.config("");
    config.part_bytes = 1000;
    let client = S3Client::new(config);
    let bytes = pattern(2_500);
    let read = |o: u64, l: u64| -> Result<Vec<u8>> { Ok(bytes[o as usize..(o + l) as usize].to_vec()) };
    // Two parts answered 503 once each: each is sent again, and the upload is started only once.
    s3.state.lock().unwrap().fail_parts = 2;
    client.put_multipart("big", 2_500, |_| Ok(()), read).unwrap();
    assert_eq!(s3.object("big").unwrap(), bytes);
    let log = s3.log();
    assert_eq!(log.iter().filter(|l| l.starts_with("POST") && l.contains("uploads")).count(), 1, "{log:?}");
    assert_eq!(log.iter().filter(|l| l.starts_with("PUT")).count(), 5, "{log:?}");
    // A completion whose answer is lost on the way back: the next try finds the upload gone and the
    // object there whole, which is a completed upload.
    s3.state.lock().unwrap().lose_completion = true;
    client.put_multipart("again", 2_500, |_| Ok(()), read).unwrap();
    assert_eq!(s3.object("again").unwrap(), bytes);
    // A store that stays down still ends the upload with an error after a few tries, and aborts it.
    s3.state.lock().unwrap().fail_parts = 1000;
    let err = client.put_multipart("down", 2_500, |_| Ok(()), read).unwrap_err();
    assert!(format!("{err:#}").contains("SlowDown"), "{err:#}");
    assert_eq!(s3.state.lock().unwrap().fail_parts, 1000 - 1 - PART_RETRY_DELAYS.len());
    assert!(s3.object("down").is_none());
    assert!(s3.state.lock().unwrap().uploads.is_empty());
}

#[test]
fn clearing_ends_when_the_store_keeps_listing_an_upload_it_was_told_to_abort() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config(""));
    client.put("ws/a", Bytes::from_static(b"a")).unwrap();
    // A listing that names an aborted upload once more before it catches up: aborted again, and the
    // clear goes on.
    s3.state.lock().unwrap().ghost_uploads = (vec![("ws/a".into(), "lagging".into())], 2);
    client.clear("ws/").unwrap();
    assert!(s3.keys().is_empty());
    // One that never stops naming it ends the clear with an error after three aborts, not a loop.
    s3.state.lock().unwrap().ghost_uploads = (vec![("ws/b".into(), "ghost".into())], 50);
    let err = client.clear("ws/").unwrap_err();
    assert!(format!("{err:#}").contains("told to abort"), "{err:#}");
    let aborts = s3.log().iter().filter(|l| l.starts_with("DELETE") && l.contains("uploadId=ghost")).count();
    assert_eq!(aborts, 3);
}

#[test]
fn a_listing_that_hands_back_a_token_it_gave_before_is_refused() {
    let s3 = mock_s3();
    let client = S3Client::new(s3.config(""));
    for key in ["p/a", "p/b", "p/c", "p/d", "p/e"] {
        client.put(key, Bytes::from_static(b"x")).unwrap();
    }
    assert_eq!(client.list("p/").unwrap().len(), 5);
    s3.state.lock().unwrap().repeat_token = true;
    let before = s3.log().len();
    let err = client.list("p/").unwrap_err();
    assert!(format!("{err:#}").contains("already sent"), "{err:#}");
    assert_eq!(s3.log().len() - before, 2, "it went round instead of stopping");
}

#[test]
fn numeric_character_references_in_an_answer_are_decoded() {
    assert_eq!(xml_unescape("it&#39;s &#x27;q&#X27; &amp;lt; &lt;&gt;&quot;&apos;"), "it's 'q' &lt; <>\"'");
    assert_eq!(xml_unescape("&#233;t&#xe9;"), "été");
    // Not references: kept as they are.
    assert_eq!(
        xml_unescape("a & b &#; &#xZZ; &nope; &#1114112; &#55296; &"),
        "a & b &#; &#xZZ; &nope; &#1114112; &#55296; &"
    );
    // An ETag MinIO writes with numbers is the ETag the completion names.
    let etag = xml_value("<ETag>&#34;abc&#34;</ETag>", "ETag").unwrap();
    assert_eq!(etag, "\"abc\"");
}

#[test]
fn a_long_run_of_ampersands_is_decoded_in_one_pass() {
    // 4 MiB of `&` with no `;`: scanning the rest of the value for every `&` would take hours.
    let value = "&".repeat(4 << 20);
    assert_eq!(xml_unescape(&value), value);
    let value = format!("{}&#39;", "&".repeat(4 << 20));
    assert_eq!(xml_unescape(&value), format!("{}'", "&".repeat(4 << 20)));
}

#[tokio::test]
async fn deletes_for_another_bucket_or_that_keep_failing_do_not_hold_up_the_rest() {
    use krnl_store::rusqlite::params;
    let s3 = mock_s3();
    let w = World::new("s3-delete-batch");
    with_store(&w, s3.config("ws"));
    let note = |bucket: &str, objects: &[String]| {
        w.app
            .store
            .write(|wr| {
                for object in objects {
                    wr.conn().execute(
                        "insert into blobDeletes (bucket, object, at) values (?1, ?2, 1)",
                        params![bucket, object],
                    )?;
                }
                Ok(())
            })
            .unwrap();
    };
    // More older deletes than one batch holds, noted for another bucket (as after KRNL_S3_BUCKET changed).
    let (id, _) = attached(&w, b"to be deleted");
    assert_eq!(offload(&w).uploaded, 1);
    note("old-bucket", &(0..70).map(|n| format!("ws/old-{n}")).collect::<Vec<_>>());
    w.app.store.write(|wr| storage::delete(wr, &id)).unwrap();
    assert_eq!(offload(&w).deleted, 1);
    assert!(s3.object(&format!("ws/{id}")).is_none());
    // The other bucket's are kept, for a core configured for that bucket.
    assert_eq!(count(&w, "select count(*) from blobDeletes where bucket = 'old-bucket'"), 70);

    // More older deletes in this bucket than one batch holds, which the store keeps refusing: they wait
    // to be tried again, and the next pass reaches the rest.
    let (second, _) = attached(&w, b"deleted after the stuck ones");
    let mut state = OffloadState::default();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().uploaded, 1);
    let stuck: Vec<String> = (0..70).map(|n| format!("ws/stuck-{n}")).collect();
    note(&s3.bucket, &stuck);
    s3.state.lock().unwrap().fail_deletes_of = stuck;
    w.app.store.write(|wr| storage::delete(wr, &second)).unwrap();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().deleted, 0);
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().deleted, 1);
    assert!(s3.object(&format!("ws/{second}")).is_none());
    assert_eq!(count(&w, "select count(*) from blobDeletes where object like 'ws/stuck-%'"), 70);
    // Once the store takes them, they go.
    s3.state.lock().unwrap().fail_deletes_of.clear();
    state.make_due();
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().deleted, 64);
    assert_eq!(storage::offload_pass(&w.app, &mut state).unwrap().deleted, 6);
}
