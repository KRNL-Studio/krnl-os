//! Public forms' optional check. TS: hub/convex/lib/turnstile.ts.
//! Native Apps start with neither key. Only trusted Rust code can configure an App; no native
//! configuration producer is installed yet. Test providers are absent from production builds.
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::net::TcpStream;
use tokio_rustls::rustls::{self, pki_types::ServerName};
use tokio_rustls::TlsConnector;

use super::js::js_trim;

pub(super) const SITEVERIFY: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
pub(super) const TURNSTILE_FIELD: &str = "cf-turnstile-response";
const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(crate) struct Settings {
    site_key: String,
    secret: String,
    #[cfg(test)]
    pub(super) provider: Option<TestProvider>,
}

#[cfg(test)]
pub(super) type TestProvider = Arc<dyn Fn(&str, &str) -> Result<(u16, Vec<u8>), Failure> + Send + Sync>;

impl Settings {
    #[allow(dead_code, reason = "trusted native configuration producer is deferred to the tunnel phase")]
    pub(crate) fn configured(site_key: String, secret: String) -> Self {
        Self {
            site_key,
            secret,
            #[cfg(test)]
            provider: None,
        }
    }

    // TS: hub/convex/lib/turnstile.ts:12 challenge.
    pub(super) fn challenge(&self) -> Setup<'_> {
        let (site_key, secret) = (js_trim(&self.site_key), js_trim(&self.secret));
        match (site_key.is_empty(), secret.is_empty()) {
            (true, true) => Setup::Off,
            (false, false) => Setup::On(Challenge { site_key, secret }),
            _ => Setup::Incomplete,
        }
    }

    pub(super) async fn verdict(&self, secret: &str, response: &str) -> Verdict {
        #[cfg(test)]
        if let Some(provider) = &self.provider {
            return verdict(provider(secret, response));
        }
        let checked = match tokio::time::timeout(TIMEOUT, siteverify(secret, response)).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(_)) => Err(Failure::Unreadable),
            Err(_) => Err(Failure::Timeout),
        };
        verdict(checked)
    }
}

pub(super) struct Challenge<'a> {
    pub site_key: &'a str,
    pub secret: &'a str,
}
pub(super) enum Setup<'a> {
    Off,
    Incomplete,
    On(Challenge<'a>),
}
#[derive(Debug, PartialEq)]
pub(super) enum Verdict {
    Passed,
    Failed,
    Unavailable,
}
#[derive(Debug)]
pub(super) enum Failure {
    Timeout,
    Unreadable,
}

const CODES: [&str; 7] = [
    "missing-input-secret",
    "invalid-input-secret",
    "missing-input-response",
    "invalid-input-response",
    "bad-request",
    "timeout-or-duplicate",
    "internal-error",
];

#[derive(Debug, PartialEq)]
struct Reasons {
    codes: Vec<&'static str>,
    others: usize,
}

// TS: hub/convex/lib/turnstile.ts:33 reasons. Unknown data is counted, never copied to a log.
fn reasons(sent: Option<&Value>) -> Reasons {
    let all = sent.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let mut codes = Vec::new();
    let mut known = 0;
    for item in all {
        if let Some(code) = item.as_str().and_then(|s| CODES.iter().copied().find(|c| *c == s)) {
            known += 1;
            if !codes.contains(&code) {
                codes.push(code);
            }
        }
    }
    Reasons { codes, others: all.len() - known }
}

// TS: hub/convex/lib/turnstile.ts:40 verdict. No transport error, response body or credential is logged.
fn verdict(reply: Result<(u16, Vec<u8>), Failure>) -> Verdict {
    let (status, bytes) = match reply {
        Ok(reply) => reply,
        Err(error) => {
            let why = match error {
                Failure::Timeout => "timeout",
                Failure::Unreadable => "unreachable or unreadable",
            };
            tracing::warn!(why, "[turnstile] Cloudflare could not run the check");
            return Verdict::Unavailable;
        }
    };
    if !(200..300).contains(&status) {
        tracing::warn!(status, "[turnstile] Cloudflare could not run the check");
        return Verdict::Unavailable;
    }
    let body = match serde_json::from_str::<Value>(
        String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).as_ref(),
    ) {
        Ok(v) if !v.is_null() => v,
        _ => return verdict(Err(Failure::Unreadable)),
    };
    if body.get("success") == Some(&Value::Bool(true)) {
        return Verdict::Passed;
    }
    let why = reasons(body.get("error-codes"));
    if why.codes.iter().any(|c| c.ends_with("-secret")) {
        tracing::error!(?why, "[turnstile] Cloudflare does not accept TURNSTILE_SECRET_KEY");
        return Verdict::Unavailable;
    }
    if why.codes.contains(&"internal-error") {
        tracing::warn!(?why, "[turnstile] Cloudflare could not run the check");
        return Verdict::Unavailable;
    }
    tracing::warn!(?why, "[turnstile] the check did not pass");
    Verdict::Failed
}

static TLS: LazyLock<TlsConnector> = LazyLock::new(|| {
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("ring offers TLS 1.2 and 1.3")
        .with_root_certificates(rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() })
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    TlsConnector::from(Arc::new(config))
});

fn request(secret: &str, response: &str) -> anyhow::Result<hyper::Request<Full<Bytes>>> {
    let body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("secret", secret)
        .append_pair("response", response)
        .finish();
    Ok(hyper::Request::post(
        SITEVERIFY.strip_prefix("https://challenges.cloudflare.com").expect("fixed Siteverify origin"),
    )
    .header("host", "challenges.cloudflare.com")
    .header("content-type", "application/x-www-form-urlencoded")
    .body(Full::new(Bytes::from(body)))?)
}

// Fixed HTTPS destination with normal certificate verification. The five-second caller timeout
// covers DNS, connection, TLS, headers and JSON bytes; no caller can choose an endpoint.
async fn siteverify(secret: &str, response: &str) -> anyhow::Result<(u16, Vec<u8>)> {
    let tcp = TcpStream::connect(("challenges.cloudflare.com", 443)).await?;
    let stream = TLS.connect(ServerName::try_from("challenges.cloudflare.com")?, tcp).await?;
    let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await?;
    struct Connection(tokio::task::JoinHandle<Result<(), hyper::Error>>);
    impl Drop for Connection {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _connection = Connection(tokio::spawn(connection));
    let response = sender.send_request(request(secret, response)?).await?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Ok((status, Vec::new()));
    }
    let body = response.into_body().collect().await?.to_bytes().to_vec();
    Ok((status, body))
}

#[cfg(test)]
mod tests;
