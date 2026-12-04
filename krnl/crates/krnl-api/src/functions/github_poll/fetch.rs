//! One polite request to GitHub's REST API as the person signed in on this device: conditional on the
//! ETag it was last given, and reading what GitHub says about its rate limit as it goes.

use std::cell::Cell;
use std::time::Duration;

use krnl_core::{AppError, AppResult};
use serde_json::Value;

use crate::functions::github_device::reconnect;
use crate::outbound::{Outbound, Request};

const TIMEOUT: Duration = Duration::from_secs(15);
/// A page of pull requests or commits is far smaller; this keeps one odd answer from taking memory.
const LIMIT: usize = 8 * 1024 * 1024;

/// What one request brought back.
pub(super) enum Got {
    /// GitHub answered 304: nothing changed since the ETag was given. It does not count against the rate limit.
    Same,
    Fresh {
        body: Value,
        etag: Option<String>,
    },
}

/// What GitHub last said about the rate limit, kept for the poller to read after a repository.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct Limits {
    /// Requests left in this window.
    pub(super) remaining: Option<u64>,
    /// When the window resets, in milliseconds since the epoch.
    pub(super) reset_at: Option<f64>,
    /// Seconds GitHub asked to wait (`Retry-After`), on a refusal.
    pub(super) retry_after: Option<f64>,
    /// GitHub refused a request for the rate limit.
    pub(super) limited: bool,
}

pub(super) struct Fetcher<'a> {
    pub(super) out: &'a Outbound,
    pub(super) token: &'a str,
    pub(super) limits: &'a Cell<Limits>,
}

pub(super) fn rate_limited() -> AppError {
    AppError::app("github_rate_limited", "GitHub is limiting requests. KRNL OS waits and checks again later.")
}

pub(super) fn unavailable() -> AppError {
    AppError::app("github_unavailable", "GitHub could not answer. KRNL OS tries again soon.")
}

pub(super) fn access() -> AppError {
    AppError::app(
        "github_access",
        "Your GitHub account cannot read this repository any more. Check its access on GitHub.",
    )
}

impl Fetcher<'_> {
    /// GETs `path` on api.github.com, sending `etag` as `If-None-Match` when there is one.
    pub(super) fn get(&self, path: &str, etag: Option<&str>) -> AppResult<Got> {
        let mut request = Request::new("GET", &format!("https://api.github.com{path}"), TIMEOUT)
            .header("accept", "application/vnd.github+json")
            .header("authorization", &format!("Bearer {}", self.token))
            .header("user-agent", "KRNL-OS")
            .header("x-github-api-version", "2022-11-28")
            .limit(LIMIT)
            .reject_redirects();
        if let Some(etag) = etag.filter(|e| !e.is_empty()) {
            request = request.header("if-none-match", etag);
        }
        let response = self.out.send(&request).map_err(|_| unavailable())?;
        let number = |name: &str| response.header(name).and_then(|v| v.trim().parse::<f64>().ok());
        let mut limits = self.limits.get();
        if let Some(remaining) = number("x-ratelimit-remaining") {
            limits.remaining = Some(remaining.max(0.0) as u64);
        }
        if let Some(reset) = number("x-ratelimit-reset") {
            limits.reset_at = Some(reset * 1000.0);
        }
        let retry_after = number("retry-after");
        if retry_after.is_some() {
            limits.retry_after = retry_after;
        }
        let refused_for_rate = response.status == 429
            || (response.status == 403 && (retry_after.is_some() || limits.remaining == Some(0)));
        limits.limited |= refused_for_rate;
        self.limits.set(limits);
        match response.status {
            304 => Ok(Got::Same),
            401 => Err(reconnect()),
            _ if refused_for_rate => Err(rate_limited()),
            403 | 404 | 410 | 451 => Err(access()),
            _ if response.ok() => {
                let body = response.json().ok_or_else(unavailable)?;
                Ok(Got::Fresh { body, etag: response.header("etag") })
            }
            _ => Err(unavailable()),
        }
    }

    /// GETs `path` and expects an answer: a 304 to a request without an ETag is GitHub misbehaving.
    pub(super) fn fresh(&self, path: &str) -> AppResult<Value> {
        match self.get(path, None)? {
            Got::Fresh { body, .. } => Ok(body),
            Got::Same => Err(unavailable()),
        }
    }
}
