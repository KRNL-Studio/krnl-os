//! GitHub Device Flow and user-token REST requests. Errors carry fixed local messages.

use std::time::Duration;

use krnl_core::{AppError, AppResult};
use serde_json::Value;

use super::{now, reconnect, Pair, Problem, MAX_FLOW_SECONDS};
use crate::outbound::{Outbound, Request};

pub(super) const ENDPOINT: &str = "https://github.com/login/oauth/access_token";

pub(super) struct OAuth(pub(super) Value);

pub(super) enum OAuthError {
    Pending,
    SlowDown(Duration),
    Retry,
    Expired,
    Denied,
    Disabled,
    Failed,
}

impl OAuth {
    pub(super) fn pair(self) -> AppResult<Pair> {
        let response = self.0;
        let read = || {
            // `ghu_` from a GitHub App, `gho_` from an OAuth App (KRNL OS's own).
            let full = response["access_token"].as_str()?;
            let (prefix, access) = ["ghu_", "gho_"].into_iter().find_map(|p| Some((p, full.strip_prefix(p)?)))?;
            let refresh = response["refresh_token"].as_str()?.strip_prefix("ghr_")?;
            let valid =
                |s: &str| !s.is_empty() && s.len() <= 512 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
            if !valid(access) || !valid(refresh) || !response["token_type"].as_str()?.eq_ignore_ascii_case("bearer") {
                return None;
            }
            let at = now();
            let access_for = response["expires_in"].as_u64()?.min(28_800);
            let refresh_for = response["refresh_token_expires_in"].as_u64()?.min(15_897_600);
            if access_for == 0 || refresh_for == 0 {
                return None;
            }
            Some(Pair {
                access: format!("{prefix}{access}"),
                access_until: at + access_for,
                refresh: format!("ghr_{refresh}"),
                refresh_until: at + refresh_for,
            })
        };
        read().ok_or_else(|| Problem::Failed.error())
    }
}

pub(super) fn oauth(
    out: &Outbound,
    url: &str,
    params: &[(&str, &str)],
    timeout: Duration,
) -> Result<OAuth, OAuthError> {
    let mut form = url::form_urlencoded::Serializer::new(String::new());
    form.extend_pairs(params);
    let request = Request::new("POST", url, timeout)
        .header("accept", "application/json")
        .header("content-type", "application/x-www-form-urlencoded")
        .header("user-agent", "KRNL-OS")
        .body(form.finish())
        .limit(64 * 1024)
        .reject_redirects();
    let response = out.send(&request).map_err(|_| OAuthError::Retry)?;
    let body = response.json().unwrap_or(Value::Null);
    match body["error"].as_str() {
        Some("authorization_pending") => Err(OAuthError::Pending),
        Some("slow_down") => Err(OAuthError::SlowDown(Duration::from_secs(
            body["interval"].as_u64().unwrap_or_default().min(MAX_FLOW_SECONDS),
        ))),
        Some("expired_token" | "token_expired") => Err(OAuthError::Expired),
        Some("access_denied") => Err(OAuthError::Denied),
        Some("device_flow_disabled" | "incorrect_client_credentials") => Err(OAuthError::Disabled),
        Some(_) => Err(OAuthError::Failed),
        None if response.ok() && body.is_object() => Ok(OAuth(body)),
        None if response.status >= 500 || response.status == 429 => Err(OAuthError::Retry),
        None => Err(OAuthError::Failed),
    }
}

pub(crate) fn api(out: &Outbound, path: &str, token: &str, timeout: Duration) -> AppResult<Value> {
    let request = Request::new("GET", &format!("https://api.github.com{path}"), timeout)
        .header("accept", "application/vnd.github+json")
        .header("authorization", &format!("Bearer {token}"))
        .header("user-agent", "KRNL-OS")
        .header("x-github-api-version", "2022-11-28")
        .reject_redirects();
    let unavailable = || AppError::app("github_unavailable", "GitHub could not answer. Try again.");
    let response = out.send(&request).map_err(|_| unavailable())?;
    match response.status {
        401 => Err(reconnect()),
        429 => Err(AppError::app("github_rate_limited", "GitHub is limiting requests. Try again later.")),
        403 if response.header("x-ratelimit-remaining").as_deref() == Some("0")
            || response.header("retry-after").is_some() =>
        {
            Err(AppError::app("github_rate_limited", "GitHub is limiting requests. Try again later."))
        }
        403 | 404 => Err(AppError::app(
            "github_access", "Your GitHub account cannot access that installation or repository. Check your organisation and repository access.",
        )),
        _ if response.ok() => response.json().ok_or_else(unavailable),
        _ => Err(unavailable()),
    }
}
