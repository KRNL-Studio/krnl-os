//! Public forms' optional check. TS: hub/convex/lib/turnstile.ts.
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;

use super::js::js_trim;
use super::link_preview::fetch::TLS;

pub(super) const SITEVERIFY: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
pub(super) const TURNSTILE_FIELD: &str = "cf-turnstile-response";
const TIMEOUT: Duration = Duration::from_secs(5);

// TS: hub/convex/lib/turnstile.ts:10 challenge, which reads both keys from `process.env` on every call.
// `env` is that lookup: `std::env::var` for the routes, a fixture in tests.
pub(super) fn challenge(env: &dyn Fn(&str) -> Option<String>) -> Setup {
    let site_key = env("TURNSTILE_SITE_KEY").map(|v| js_trim(&v).to_owned()).unwrap_or_default();
    let secret = env("TURNSTILE_SECRET_KEY").map(|v| js_trim(&v).to_owned()).unwrap_or_default();
    match (site_key.is_empty(), secret.is_empty()) {
        (true, true) => Setup::Off,
        (false, false) => Setup::On(Challenge { site_key, secret }),
        _ => Setup::Incomplete,
    }
}

// TS: hub/convex/lib/turnstile.ts:37 verdict. The five seconds cover the connection, the headers and the body.
pub(super) async fn verdict(secret: String, response: String) -> Verdict {
    let reply = match tokio::time::timeout(TIMEOUT, siteverify(&secret, &response)).await {
        Ok(Ok(reply)) => Ok(reply),
        Ok(Err(_)) => Err(Failure::Unreadable),
        Err(_) => Err(Failure::Timeout),
    };
    verdict_of(reply)
}

pub(super) struct Challenge {
    pub site_key: String,
    pub secret: String,
}
pub(super) enum Setup {
    Off,
    Incomplete,
    On(Challenge),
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

// TS: hub/convex/lib/turnstile.ts:30 reasons. Unknown data is counted, never copied to a log.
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

// TS: hub/convex/lib/turnstile.ts:45-67, given what Siteverify answered. No transport error, response body or
// credential is logged.
pub(super) fn verdict_of(reply: Result<(u16, Vec<u8>), Failure>) -> Verdict {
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
        _ => return verdict_of(Err(Failure::Unreadable)),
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

// TS: hub/convex/lib/turnstile.ts:39-44 fetch(SITEVERIFY): the fixed address, with the certificate checked as
// Node's fetch checks it.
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
