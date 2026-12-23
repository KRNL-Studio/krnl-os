use std::time::Duration;

use async_trait::async_trait;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, StatusCode};
use zeroize::Zeroizing;

const DEFAULT_FROM: &str = "KRNL Cloud <support@krnl.studio>";

pub(super) enum SendError {
    Transport,
    NotConnected,
    Http(StatusCode),
}

impl SendError {
    pub(super) fn definitely_rejected(&self) -> bool {
        match *self {
            Self::NotConnected => true,
            // A timeout or idempotency conflict may still refer to an accepted request.
            Self::Http(status) => {
                status.is_client_error() && !matches!(status, StatusCode::REQUEST_TIMEOUT | StatusCode::CONFLICT)
            }
            Self::Transport => false,
        }
    }
}

#[async_trait]
pub(super) trait Sender: Sync {
    async fn send(&self, id: &str, payload: String) -> Result<(), SendError>;
}

#[derive(Clone)]
pub(crate) struct Resend {
    pub(super) from: String,
    endpoint: String,
    authorization: HeaderValue,
    client: Client,
}

impl Resend {
    pub(crate) fn read(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let Some(key) = get("KRNL_CLOUD_RESEND_API_KEY")
            .map(Zeroizing::new)
            .filter(|key| !key.is_empty() && !key.chars().any(char::is_whitespace))
        else {
            tracing::warn!("customer email queued until KRNL_CLOUD_RESEND_API_KEY is configured");
            return None;
        };
        let bearer = Zeroizing::new(format!("Bearer {}", key.as_str()));
        let Ok(mut authorization) = HeaderValue::from_str(&bearer) else {
            tracing::warn!("customer email queued because KRNL_CLOUD_RESEND_API_KEY is invalid");
            return None;
        };
        authorization.set_sensitive(true);
        let from = get("KRNL_CLOUD_RESEND_FROM").unwrap_or_else(|| DEFAULT_FROM.into());
        let address = from.split_once('<').and_then(|(_, rest)| rest.strip_suffix('>')).unwrap_or(&from);
        if from.chars().any(char::is_control)
            || address.contains(['<', '>', ',', ';'])
            || crate::invites::normalise_email(address).is_none()
        {
            tracing::warn!("customer email queued because KRNL_CLOUD_RESEND_FROM is invalid");
            return None;
        }
        let _ = rustls::crypto::ring::default_provider().install_default();
        let Ok(client) = Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()
        else {
            tracing::warn!("customer email queued because the Resend HTTP client could not start");
            return None;
        };
        Some(Self { from, endpoint: "https://api.resend.com/emails".into(), authorization, client })
    }

    #[cfg(test)]
    pub(crate) fn set_test_endpoint(&mut self, endpoint: String) {
        self.endpoint = endpoint;
    }
}

#[async_trait]
impl Sender for Resend {
    async fn send(&self, id: &str, payload: String) -> Result<(), SendError> {
        self.send_bytes(id, payload.into()).await
    }
}

impl Resend {
    pub(super) async fn send_bytes(&self, id: &str, payload: axum::body::Bytes) -> Result<(), SendError> {
        let response = self
            .client
            .post(&self.endpoint)
            .header(AUTHORIZATION, self.authorization.clone())
            .header("Idempotency-Key", id)
            .header(CONTENT_TYPE, "application/json")
            .body(payload)
            .send()
            .await
            .map_err(|error| {
                if error.is_connect() && !error.is_timeout() {
                    SendError::NotConnected
                } else {
                    SendError::Transport
                }
            })?;
        let status = response.status();
        if status.is_success() {
            Ok(())
        } else {
            Err(SendError::Http(status))
        }
    }
}
